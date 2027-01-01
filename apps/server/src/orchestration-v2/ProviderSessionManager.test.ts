import { publishAppMonitors } from "../monitors/appMonitorCounts.ts";
import * as NetAddress from "effect/net/NetAddress";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as ApiKeyStore from "../secrets/ApiKeyStore.ts";
import * as Redacted from "effect/Redacted";
import { makeToolGate } from "../secrets/ToolGate.ts";
import type { Peer } from "../secrets/ApiKeyLedger.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  CheckpointId,
  EnvironmentId,
  EventId,
  MessageId,
  type ModelSelection,
  NodeId,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2RestartCancelledBackgroundWork,
  type OrchestrationV2TurnItem,
  TurnItemId,
  type Project,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ThreadId,
  ServerSettingsError,
  type ThreadToolOverrides,
  type McpServerProjectOverrides,
  type ServerSettings as ServerSettingsType,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Metric from "effect/Metric";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scheduler from "effect/Scheduler";
import * as Semaphore from "effect/Semaphore";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";
import { HttpServer } from "effect/http";

import { ProviderWorkspaceMissingError } from "../provider/Errors.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as McpProviderSession from "@t3tools/provider-core/server/mcpSession";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as CommandRelay from "../mcp/CommandRelay.ts";
import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SharedSkills from "../sharedSkills/SharedSkills.ts";
import type { MemoryPressureReading } from "../process/memoryPressure.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as ServerConfig from "../config.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import { ProviderStorageRetry } from "../persistence/retrySqliteFull.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderEventIngestor from "./ProviderEventIngestor.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as CommandOutputHub from "./CommandOutputHub.ts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import {
  makeProviderFailure,
  makeProviderRetryTurnItem,
  SELECTION_CHANGED,
} from "@t3tools/provider-core/server/failure";

const isProviderStreamError = Schema.is(ProviderAdapter.ProviderAdapterEventStreamError);
const layerTestDatabase = SqlitePersistence.layerMemory;
const layerTestStores = Layer.merge(EventStore.layer, ProjectionStore.layer).pipe(
  Layer.provide(layerTestDatabase),
);
const layerTestEventSink = EventSink.layer.pipe(
  Layer.provide(Layer.mergeAll(layerTestStores, layerTestDatabase)),
);
const layerFailingReleaseEventSink = Layer.effect(
  EventSink.EventSinkV2,
  Effect.gen(function* () {
    const delegate = yield* EventSink.EventSinkV2;
    return EventSink.EventSinkV2.of({
      ...delegate,
      write: (input) =>
        input.events.some(
          (event) =>
            event.type === "provider-session.updated" &&
            (event.payload.status === "stopped" || event.payload.status === "error"),
        )
          ? Effect.fail(new EventSink.EventSinkWriteError({ eventCount: input.events.length }))
          : delegate.write(input),
    });
  }),
).pipe(Layer.provide(layerTestEventSink));

interface FlakyReleaseWrites {
  /** Which release writes fail right now. */
  readonly failing: Ref.Ref<"none" | "session" | "session-and-requests">;
  /** Receives one item per failed write. */
  readonly failures: Queue.Queue<void>;
  /** Holds runtime request writes: completes `paused`, then waits for `resume`. */
  readonly pauseRequestWrites?: {
    readonly paused: Deferred.Deferred<void>;
    readonly resume: Deferred.Deferred<void>;
  };
}

// Fails release writes with a defect, the way a failed SQL commit surfaces.
const layerFlakyReleaseEventSink = (flaky: FlakyReleaseWrites) =>
  Layer.effect(
    EventSink.EventSinkV2,
    Effect.gen(function* () {
      const delegate = yield* EventSink.EventSinkV2;
      return EventSink.EventSinkV2.of({
        ...delegate,
        write: (input) =>
          Effect.gen(function* () {
            const failing = yield* Ref.get(flaky.failing);
            const fails = input.events.some(
              (event) =>
                (failing !== "none" &&
                  event.type === "provider-session.updated" &&
                  (event.payload.status === "stopped" || event.payload.status === "error")) ||
                (failing === "session-and-requests" && event.type === "runtime-request.updated"),
            );
            const pause = flaky.pauseRequestWrites;
            if (
              pause !== undefined &&
              input.events.some((event) => event.type === "runtime-request.updated")
            ) {
              yield* Deferred.succeed(pause.paused, undefined);
              yield* Deferred.await(pause.resume);
            }
            if (!fails) return yield* delegate.write(input);
            yield* Queue.offer(flaky.failures, undefined);
            return yield* Effect.die(new Error("simulated commit failure"));
          }),
      });
    }),
  ).pipe(Layer.provide(layerTestEventSink));

// Once armed, holds the next attach write until the writer is interrupted.
// Holds the first stopped/error session write before it persists.
const layerPausingReleaseStatusEventSink = (pause: {
  readonly paused: Deferred.Deferred<void>;
  readonly resume: Deferred.Deferred<void>;
}) =>
  Layer.effect(
    EventSink.EventSinkV2,
    Effect.gen(function* () {
      const delegate = yield* EventSink.EventSinkV2;
      return EventSink.EventSinkV2.of({
        ...delegate,
        write: (input) =>
          Effect.gen(function* () {
            const releaseStatus = input.events.some(
              (event) =>
                event.type === "provider-session.updated" &&
                (event.payload.status === "stopped" || event.payload.status === "error"),
            );
            if (releaseStatus && (yield* Deferred.succeed(pause.paused, undefined))) {
              yield* Deferred.await(pause.resume);
            }
            return yield* delegate.write(input);
          }),
      });
    }),
  ).pipe(Layer.provide(layerTestEventSink));

/** Every write runs `before` first, which can hold it for as long as storage is away. */
const layerStallingEventSink = (before: Effect.Effect<void>) =>
  Layer.effect(
    EventSink.EventSinkV2,
    Effect.map(EventSink.EventSinkV2, (delegate) =>
      EventSink.EventSinkV2.of({
        ...delegate,
        write: (input) => Effect.andThen(before, delegate.write(input)),
      }),
    ),
  ).pipe(Layer.provide(layerTestEventSink));

// A locked database, as the real sink meets it: only a writer that waits for storage gets past.
const layerLockedNotesEventSink = Layer.effect(
  EventSink.EventSinkV2,
  Effect.gen(function* () {
    const delegate = yield* EventSink.EventSinkV2;
    return EventSink.EventSinkV2.of({
      ...delegate,
      writeWithEffects: (input) =>
        Effect.gen(function* () {
          if ((yield* ProviderStorageRetry) === null)
            return yield* new EventSink.EventSinkWriteError({
              eventCount: input.events.length,
              cause: Object.assign(new Error("database is locked"), { errcode: 5 }),
            });
          return yield* delegate.writeWithEffects(input);
        }),
    });
  }),
).pipe(Layer.provide(layerTestEventSink));

const layerPausingAttachEventSink = (pause: {
  readonly armed: Ref.Ref<boolean>;
  readonly paused: Deferred.Deferred<void>;
}) =>
  Layer.effect(
    EventSink.EventSinkV2,
    Effect.gen(function* () {
      const delegate = yield* EventSink.EventSinkV2;
      return EventSink.EventSinkV2.of({
        ...delegate,
        write: (input) =>
          Effect.gen(function* () {
            const attach = input.events.some((event) => event.type === "provider-session.attached");
            if (attach && (yield* Ref.getAndSet(pause.armed, false))) {
              yield* Deferred.succeed(pause.paused, undefined);
              return yield* Effect.never;
            }
            return yield* delegate.write(input);
          }),
      });
    }),
  ).pipe(Layer.provide(layerTestEventSink));

const layerBeforeUnchangedWriteEventSink = (
  before: Ref.Ref<Effect.Effect<void>>,
  // One effect runs before each turn-item write, in order.
  beforeTurnItems: Ref.Ref<ReadonlyArray<Effect.Effect<void>>> | undefined,
) =>
  Layer.effect(
    EventSink.EventSinkV2,
    Effect.gen(function* () {
      const delegate = yield* EventSink.EventSinkV2;
      return EventSink.EventSinkV2.of({
        ...delegate,
        writeIfProviderThreadUnchanged: (input) =>
          Ref.getAndSet(before, Effect.void).pipe(
            Effect.flatten,
            Effect.andThen(delegate.writeIfProviderThreadUnchanged(input)),
          ),
        writeIfTurnItemUnchanged: (input) =>
          (beforeTurnItems === undefined
            ? Effect.void
            : Ref.modify(beforeTurnItems, ([next, ...rest]) => [next ?? Effect.void, rest]).pipe(
                Effect.flatten,
              )
          ).pipe(Effect.andThen(delegate.writeIfTurnItemUnchanged(input))),
      });
    }),
  ).pipe(Layer.provide(layerTestEventSink));

const CodexCapabilities: OrchestrationV2ProviderCapabilities = CodexProviderCapabilitiesV2;
const ExclusiveCapabilities: OrchestrationV2ProviderCapabilities = {
  ...CodexCapabilities,
  sessions: {
    ...CodexCapabilities.sessions,
    supportsMultipleProviderThreadsPerSession: false,
  },
};

interface TestProviderRuntimeState {
  /** Programs, also those whose session never opened. Each adds to `closeCount` at its end. */
  readonly startCount: number;
  readonly openCount: number;
  readonly closeCount: number;
  readonly interruptCount: number;
  readonly resumeCount: number;
  readonly unloadedNativeThreadIds: ReadonlyArray<string>;
  readonly eventQueues: ReadonlyMap<
    string,
    Queue.Queue<ProviderAdapter.ProviderAdapterV2Event, Cause.Done>
  >;
}

const emptyState: TestProviderRuntimeState = {
  startCount: 0,
  openCount: 0,
  closeCount: 0,
  interruptCount: 0,
  resumeCount: 0,
  unloadedNativeThreadIds: [],
  eventQueues: new Map(),
};

const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
} satisfies ModelSelection;
const CODEX_DRIVER = ProviderDriverKind.make("codex");

const runtimePolicy = {
  runtimeMode: "full-access",
  interactionMode: "default",
  cwd: process.cwd(),
} satisfies ProviderAdapter.ProviderAdapterV2RuntimePolicy;

function makeProviderSession(input: {
  readonly providerSessionId: ProviderSessionId;
  readonly now: DateTime.Utc;
  readonly capabilities?: OrchestrationV2ProviderCapabilities;
}): OrchestrationV2ProviderSession {
  return {
    id: input.providerSessionId,
    driver: CODEX_DRIVER,
    providerInstanceId: modelSelection.instanceId,
    status: "ready",
    cwd: process.cwd(),
    model: "gpt-5.4",
    capabilities: input.capabilities ?? CodexCapabilities,
    createdAt: input.now,
    updatedAt: input.now,
    lastError: null,
  };
}

function makeThreadCreatedEvent(input: {
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly threadId: ThreadId;
  readonly now: DateTime.Utc;
  readonly projectId?: ProjectId;
  readonly lineage?: OrchestrationV2AppThread["lineage"];
  readonly creationSource?: OrchestrationV2AppThread["creationSource"];
  readonly toolOverrides?: ThreadToolOverrides;
}) {
  return Effect.gen(function* () {
    const projectId =
      input.projectId ??
      (yield* input.idAllocator.allocate.project({
        fixtureName: "provider-session-manager",
      }));
    const providerThreadId = input.idAllocator.derive.providerThread({
      driver: CODEX_DRIVER,
      nativeThreadId: "native-thread",
    });
    const thread: OrchestrationV2AppThread = {
      createdBy: "user",
      creationSource: input.creationSource ?? "web",
      id: input.threadId,
      projectId,
      title: "Provider session manager",
      providerInstanceId: modelSelection.instanceId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: providerThreadId,
      lineage: input.lineage ?? {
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
      ...(input.toolOverrides === undefined ? {} : { toolOverrides: input.toolOverrides }),
    };
    return {
      id: yield* input.idAllocator.allocate.event({ threadId: input.threadId }),
      type: "thread.created" as const,
      threadId: input.threadId,
      occurredAt: input.now,
      payload: thread,
    };
  });
}

function makeProviderThread(input: {
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly threadId: ThreadId;
  readonly providerSessionId: ProviderSessionId;
  readonly now: DateTime.Utc;
  readonly nativeThreadId?: string;
}): OrchestrationV2ProviderThread {
  const nativeThreadId = input.nativeThreadId ?? "native-thread";
  return {
    id: input.idAllocator.derive.providerThread({
      driver: CODEX_DRIVER,
      nativeThreadId,
    }),
    driver: CODEX_DRIVER,
    providerInstanceId: modelSelection.instanceId,
    providerSessionId: input.providerSessionId,
    appThreadId: input.threadId,
    ownerNodeId: null,
    nativeThreadRef: {
      driver: CODEX_DRIVER,
      nativeId: nativeThreadId,
      strength: "strong",
    },
    nativeConversationHeadRef: null,
    status: "idle",
    firstRunOrdinal: null,
    lastRunOrdinal: null,
    handoffIds: [],
    forkedFrom: null,
    createdAt: input.now,
    updatedAt: input.now,
  };
}

function unimplemented(detail: string) {
  return Effect.fail(
    new ProviderAdapter.ProviderAdapterProtocolError({
      driver: CODEX_DRIVER,
      detail,
    }),
  );
}

const makeProviderAdapter = Effect.fnUntraced(function* (
  state: Ref.Ref<TestProviderRuntimeState>,
  options: {
    readonly instanceId?: ProviderInstanceId;
    readonly driver?: ProviderDriverKind;
    /** True, or the error the adapter reports for the session right before. */
    readonly failEventStream?: boolean | string;
    readonly endEventStream?: boolean;
    readonly capabilities?: OrchestrationV2ProviderCapabilities;
    readonly mcpConfigs?: Ref.Ref<
      ReadonlyArray<McpProviderSession.McpProviderSessionConfig | undefined>
    >;
    readonly beforeOpen?: (input: {
      readonly providerSessionId: ProviderSessionId;
      readonly initialProviderItemIdentityVersion?: 2;
    }) => Effect.Effect<void>;
    readonly keepWarmHoldUntil?: Effect.Effect<number | null>;
    readonly holdsSkillHooks?: Effect.Effect<boolean>;
    readonly hasPendingBackgroundWork?: Effect.Effect<boolean>;
    readonly backgroundJobs?: ProviderAdapter.ProviderAdapterV2SessionRuntime["backgroundJobs"];
    readonly hasLiveBackgroundProcess?: Effect.Effect<boolean>;
    readonly hasPendingBackgroundWorkForThread?: Effect.Effect<boolean>;
    readonly canReuseLoadedThread?: (thread: OrchestrationV2ProviderThread) => boolean;
    readonly canResumeAfterRelease?: boolean;
    readonly scopeUnit?: string;
    /** False models a runtime whose background tasks can outlive its process. */
    readonly backgroundTasksEndWithProcess?: boolean;
    readonly hangSessionScopeClose?: boolean;
    readonly hangFirstSessionScopeClose?: boolean;
    readonly startTurn?: Effect.Effect<void>;
    readonly interruptTurn?: Effect.Effect<void>;
    readonly beforeUnload?: Effect.Effect<void>;
    /** Registers the process's closeCount finalizer before `beforeOpen` runs. */
    readonly spawnBeforeOpen?: boolean;
    /** Completed when a hanging scope close reaches its wedged finalizer. */
    readonly scopeCloseGate?: Deferred.Deferred<void>;
    readonly scopeCloseReached?: Deferred.Deferred<void>;
    readonly eventStreamsEnded?: Queue.Queue<ProviderSessionId>;
    readonly closed?: Deferred.Deferred<void>;
    readonly releaseOnNetworkChange?: Effect.Effect<boolean>;
    readonly programReplaced?: Effect.Effect<boolean>;
    /** Replaces methods of the runtime. */
    readonly runtime?: Partial<ProviderAdapter.ProviderAdapterV2SessionRuntime>;
  } = {},
) {
  const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
  const countClose = Effect.acquireRelease(
    Ref.update(state, (current) => ({ ...current, startCount: current.startCount + 1 })),
    () =>
      Ref.update(state, (current) => ({
        ...current,
        closeCount: current.closeCount + 1,
      })).pipe(
        Effect.andThen(
          options.closed === undefined ? Effect.void : Deferred.succeed(options.closed, undefined),
        ),
      ),
  );
  // Registered after countClose so it runs first on scope close, wedging the
  // close before the closeCount finalizer, like a provider process that never
  // yields its message stream.
  const hangClose = Effect.addFinalizer(() =>
    (options.scopeCloseReached === undefined
      ? Effect.void
      : Deferred.succeed(options.scopeCloseReached, undefined)
    ).pipe(
      Effect.andThen(
        options.scopeCloseGate === undefined
          ? Effect.never
          : Deferred.await(options.scopeCloseGate),
      ),
    ),
  );
  let openedSessions = 0;
  return ProviderAdapter.ProviderAdapterV2.of({
    instanceId: options.instanceId ?? modelSelection.instanceId,
    driver: options.driver ?? CODEX_DRIVER,
    getCapabilities: () => Effect.succeed(options.capabilities ?? CodexCapabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: (input) =>
      Effect.gen(function* () {
        const openOrdinal = ++openedSessions;
        if (options.spawnBeforeOpen === true) {
          yield* countClose;
          if (
            options.hangSessionScopeClose === true ||
            (options.hangFirstSessionScopeClose === true && openOrdinal === 1)
          )
            yield* hangClose;
        }
        if (options.mcpConfigs !== undefined && options.spawnBeforeOpen === true) {
          const mcpConfig = yield* mcpSessions.read(input.threadId);
          yield* Ref.update(options.mcpConfigs, (configs) => [...configs, mcpConfig]);
        }
        if (options.beforeOpen !== undefined) {
          yield* options.beforeOpen(input);
        }
        if (options.mcpConfigs !== undefined && options.spawnBeforeOpen !== true) {
          const mcpConfig = yield* mcpSessions.read(input.threadId);
          yield* Ref.update(options.mcpConfigs, (configs) => [...configs, mcpConfig]);
        }
        const now = yield* DateTime.now;
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event, Cause.Done>();
        const session = makeProviderSession({
          providerSessionId: input.providerSessionId,
          now,
          ...(options.capabilities === undefined ? {} : { capabilities: options.capabilities }),
        });
        yield* Ref.update(state, (current) => {
          const eventQueues = new Map(current.eventQueues);
          eventQueues.set(String(input.providerSessionId), events);
          return {
            ...current,
            openCount: current.openCount + 1,
            eventQueues,
          };
        });
        if (options.spawnBeforeOpen !== true) {
          yield* countClose;
          if (
            options.hangSessionScopeClose === true ||
            (options.hangFirstSessionScopeClose === true && openOrdinal === 1)
          )
            yield* hangClose;
        }

        return {
          instanceId: options.instanceId ?? modelSelection.instanceId,
          driver: CODEX_DRIVER,
          providerSessionId: input.providerSessionId,
          providerSession: session,
          events: options.endEventStream
            ? Stream.empty
            : options.failEventStream
              ? Stream.fromIterable(
                  typeof options.failEventStream === "string"
                    ? [
                        {
                          type: "provider_session.updated" as const,
                          driver: CODEX_DRIVER,
                          providerSession: {
                            ...session,
                            status: "error" as const,
                            lastError: options.failEventStream,
                          },
                        },
                      ]
                    : [],
                ).pipe(
                  Stream.concat(
                    Stream.fail(
                      new ProviderAdapter.ProviderAdapterEventStreamError({
                        driver: CODEX_DRIVER,
                        providerSessionId: input.providerSessionId,
                        cause: {
                          _tag: "AcpProcessExitedError",
                          code: 19,
                          stderr: "PRIVATE_OUTPUT /private/fixture/path",
                          cause: new Error("hidden process details"),
                        },
                      }),
                    ),
                  ),
                )
              : Stream.fromQueue(events).pipe(
                  Stream.ensuring(
                    options.eventStreamsEnded === undefined
                      ? Effect.void
                      : Queue.offer(options.eventStreamsEnded, input.providerSessionId),
                  ),
                ),
          ...(options.backgroundTasksEndWithProcess === false
            ? {}
            : { backgroundTasksEndWithProcess: true as const }),
          ...(options.keepWarmHoldUntil === undefined
            ? {}
            : { keepWarmHoldUntil: options.keepWarmHoldUntil }),
          ...(options.holdsSkillHooks === undefined
            ? {}
            : { holdsSkillHooks: options.holdsSkillHooks }),
          ...(options.backgroundJobs === undefined
            ? {}
            : { backgroundJobs: options.backgroundJobs }),
          ...(options.hasLiveBackgroundProcess === undefined
            ? {}
            : { hasLiveBackgroundProcess: options.hasLiveBackgroundProcess }),
          ...(options.hasPendingBackgroundWork === undefined
            ? {}
            : { hasPendingBackgroundWork: options.hasPendingBackgroundWork }),
          ...(options.hasPendingBackgroundWorkForThread === undefined
            ? {}
            : {
                hasPendingBackgroundWorkForThread: () => options.hasPendingBackgroundWorkForThread!,
              }),
          ...(options.canReuseLoadedThread === undefined
            ? {}
            : { canReuseLoadedThread: options.canReuseLoadedThread }),
          ...(options.canResumeAfterRelease === undefined
            ? {}
            : { canResumeAfterRelease: options.canResumeAfterRelease }),
          ...(options.scopeUnit && { scopeUnit: Effect.succeed(options.scopeUnit) }),
          ...(options.releaseOnNetworkChange === undefined
            ? {}
            : { releaseOnNetworkChange: options.releaseOnNetworkChange }),
          ...(options.programReplaced && { programReplaced: options.programReplaced }),
          ensureThread: () => unimplemented("ensureThread unused in test"),
          resumeThread: (threadInput) =>
            Ref.update(state, (current) => ({
              ...current,
              resumeCount: current.resumeCount + 1,
            })).pipe(Effect.as(threadInput.providerThread)),
          startTurn: () => options.startTurn ?? Effect.void,
          compactThread: () => options.startTurn ?? Effect.void,
          steerTurn: () => Effect.void,
          interruptTurn: () =>
            Ref.update(state, (current) => ({
              ...current,
              interruptCount: current.interruptCount + 1,
            })).pipe(Effect.andThen(options.interruptTurn ?? Effect.void)),
          unloadThread: ({ providerThread }) =>
            (options.beforeUnload ?? Effect.void).pipe(
              Effect.andThen(
                Ref.update(state, (current) => ({
                  ...current,
                  unloadedNativeThreadIds: [
                    ...current.unloadedNativeThreadIds,
                    providerThread.nativeThreadRef?.nativeId ?? "",
                  ],
                })),
              ),
            ),
          respondToRuntimeRequest: () => Effect.void,
          readThreadSnapshot: () => unimplemented("readThreadSnapshot unused in test"),
          rollbackThread: () => unimplemented("rollbackThread unused in test"),
          forkThread: () => unimplemented("forkThread unused in test"),
          ...options.runtime,
        } satisfies ProviderAdapter.ProviderAdapterV2SessionRuntime;
      }),
  });
});

function layerTest(input: {
  readonly state: Ref.Ref<TestProviderRuntimeState>;
  readonly driver?: ProviderDriverKind;
  readonly sharedSkillsOff?: ReadonlyArray<string>;
  readonly idleTimeoutMs?: number;
  readonly subagentIdleTimeoutMs?: number;
  readonly memoryPressureCheckIntervalMs?: number;
  readonly readMemoryPressure?: Effect.Effect<MemoryPressureReading | null>;
  readonly hasExtraLiveProcesses?: (threadId: ThreadId) => Effect.Effect<boolean>;
  readonly maxIdlePinMs?: number;
  readonly failEventStream?: boolean | string;
  readonly endEventStream?: boolean;
  readonly capabilities?: OrchestrationV2ProviderCapabilities;
  readonly mcpConfigs?: Ref.Ref<
    ReadonlyArray<McpProviderSession.McpProviderSessionConfig | undefined>
  >;
  readonly beforeOpen?: (input: {
    readonly providerSessionId: ProviderSessionId;
    readonly initialProviderItemIdentityVersion?: 2;
  }) => Effect.Effect<void>;
  readonly failReleaseEventWrites?: boolean;
  readonly lockedNoteWrites?: boolean;
  readonly flakyReleaseWrites?: FlakyReleaseWrites;
  readonly pauseAttachWrite?: Parameters<typeof layerPausingAttachEventSink>[0];
  /** Runs once, right before the next provider-thread compare-and-set write. */
  readonly beforeUnchangedWrite?: Ref.Ref<Effect.Effect<void>>;
  readonly beforeTurnItemsWrite?: Ref.Ref<ReadonlyArray<Effect.Effect<void>>>;
  /** Runs before each ProjectionStore.getThreadRecords call inside ProviderSessionManager. */
  readonly beforeGetThreadRecords?: (input: {
    readonly fields: ReadonlyArray<ProjectionStore.ProjectionRecordField>;
  }) => Effect.Effect<void>;
  /** Runs after each ProjectionStore.getThreadRecords call inside ProviderSessionManager. */
  readonly afterGetThreadRecords?: (input: {
    readonly threadId: ThreadId;
    readonly fields: ReadonlyArray<ProjectionStore.ProjectionRecordField>;
    readonly filter?: ProjectionStore.ProjectionRecordFilter;
    readonly eventSink: EventSink.EventSinkV2["Service"];
  }) => Effect.Effect<void>;
  /** Once armed, holds the next credential lookup until it is interrupted. */
  readonly pauseResolve?: {
    readonly armed: Ref.Ref<boolean>;
    readonly paused: Deferred.Deferred<void>;
  };
  readonly keepWarmHoldUntil?: Effect.Effect<number | null>;
  readonly holdsSkillHooks?: Effect.Effect<boolean>;
  readonly hasPendingBackgroundWork?: Effect.Effect<boolean>;
  readonly backgroundJobs?: ProviderAdapter.ProviderAdapterV2SessionRuntime["backgroundJobs"];
  readonly hasLiveBackgroundProcess?: Effect.Effect<boolean>;
  readonly hasPendingBackgroundWorkForThread?: Effect.Effect<boolean>;
  readonly canReuseLoadedThread?: (thread: OrchestrationV2ProviderThread) => boolean;
  readonly canResumeAfterRelease?: boolean;
  readonly scopeUnit?: string;
  readonly releaseOnNetworkChange?: Effect.Effect<boolean>;
  readonly programReplaced?: Effect.Effect<boolean>;
  readonly runtime?: Partial<ProviderAdapter.ProviderAdapterV2SessionRuntime>;
  readonly backgroundTasksEndWithProcess?: boolean;
  readonly hangSessionScopeClose?: boolean;
  readonly hangFirstSessionScopeClose?: boolean;
  readonly startTurn?: Effect.Effect<void>;
  readonly interruptTurn?: Effect.Effect<void>;
  readonly beforeUnload?: Effect.Effect<void>;
  readonly spawnBeforeOpen?: boolean;
  readonly instanceId?: ProviderInstanceId;
  readonly scopeCloseReached?: Deferred.Deferred<void>;
  readonly eventStreamsEnded?: Queue.Queue<ProviderSessionId>;
  readonly closed?: Deferred.Deferred<void>;
  readonly scopeCloseGate?: Deferred.Deferred<void>;
  readonly pauseReleaseStatusWrite?: {
    readonly paused: Deferred.Deferred<void>;
    readonly resume: Deferred.Deferred<void>;
  };
  readonly beforeWrite?: Effect.Effect<void>;
  readonly serverSettingsLayer?: ReturnType<typeof ServerSettings.layerTest>;
  readonly projectServiceLayer?: Layer.Layer<ProjectService.ProjectService>;
}) {
  const layerConfiguredEventSink =
    input.flakyReleaseWrites !== undefined
      ? layerFlakyReleaseEventSink(input.flakyReleaseWrites)
      : input.pauseAttachWrite !== undefined
        ? layerPausingAttachEventSink(input.pauseAttachWrite)
        : input.beforeUnchangedWrite !== undefined
          ? layerBeforeUnchangedWriteEventSink(
              input.beforeUnchangedWrite,
              input.beforeTurnItemsWrite,
            )
          : input.lockedNoteWrites
            ? layerLockedNotesEventSink
            : input.failReleaseEventWrites
              ? layerFailingReleaseEventSink
              : input.pauseReleaseStatusWrite !== undefined
                ? layerPausingReleaseStatusEventSink(input.pauseReleaseStatusWrite)
                : input.beforeWrite !== undefined
                  ? layerStallingEventSink(input.beforeWrite)
                  : layerTestEventSink;
  const layerRegistry = Layer.unwrap(
    makeProviderAdapter(input.state, {
      failEventStream: input.failEventStream ?? false,
      endEventStream: input.endEventStream ?? false,
      ...(input.driver === undefined ? {} : { driver: input.driver }),
      ...(input.capabilities === undefined ? {} : { capabilities: input.capabilities }),
      ...(input.mcpConfigs === undefined ? {} : { mcpConfigs: input.mcpConfigs }),
      ...(input.beforeOpen === undefined ? {} : { beforeOpen: input.beforeOpen }),
      ...(input.keepWarmHoldUntil === undefined
        ? {}
        : { keepWarmHoldUntil: input.keepWarmHoldUntil }),
      ...(input.holdsSkillHooks === undefined ? {} : { holdsSkillHooks: input.holdsSkillHooks }),
      ...(input.backgroundJobs === undefined ? {} : { backgroundJobs: input.backgroundJobs }),
      ...(input.hasLiveBackgroundProcess === undefined
        ? {}
        : { hasLiveBackgroundProcess: input.hasLiveBackgroundProcess }),
      ...(input.hasPendingBackgroundWork === undefined
        ? {}
        : { hasPendingBackgroundWork: input.hasPendingBackgroundWork }),
      ...(input.hasPendingBackgroundWorkForThread === undefined
        ? {}
        : { hasPendingBackgroundWorkForThread: input.hasPendingBackgroundWorkForThread }),
      ...(input.canReuseLoadedThread === undefined
        ? {}
        : { canReuseLoadedThread: input.canReuseLoadedThread }),
      ...(input.canResumeAfterRelease === undefined
        ? {}
        : { canResumeAfterRelease: input.canResumeAfterRelease }),
      ...(input.scopeUnit && { scopeUnit: input.scopeUnit }),
      ...(input.releaseOnNetworkChange === undefined
        ? {}
        : { releaseOnNetworkChange: input.releaseOnNetworkChange }),
      ...(input.programReplaced && { programReplaced: input.programReplaced }),
      ...(input.runtime && { runtime: input.runtime }),
      ...(input.backgroundTasksEndWithProcess === undefined
        ? {}
        : { backgroundTasksEndWithProcess: input.backgroundTasksEndWithProcess }),
      ...(input.hangFirstSessionScopeClose === undefined
        ? {}
        : { hangFirstSessionScopeClose: input.hangFirstSessionScopeClose }),
      ...(input.hangSessionScopeClose === undefined
        ? {}
        : { hangSessionScopeClose: input.hangSessionScopeClose }),
      ...(input.startTurn === undefined ? {} : { startTurn: input.startTurn }),
      ...(input.interruptTurn === undefined ? {} : { interruptTurn: input.interruptTurn }),
      ...(input.beforeUnload === undefined ? {} : { beforeUnload: input.beforeUnload }),
      ...(input.spawnBeforeOpen === undefined ? {} : { spawnBeforeOpen: input.spawnBeforeOpen }),
      ...(input.instanceId === undefined ? {} : { instanceId: input.instanceId }),
      ...(input.scopeCloseGate === undefined ? {} : { scopeCloseGate: input.scopeCloseGate }),
      ...(input.closed === undefined ? {} : { closed: input.closed }),
      ...(input.eventStreamsEnded === undefined
        ? {}
        : { eventStreamsEnded: input.eventStreamsEnded }),
      ...(input.scopeCloseReached === undefined
        ? {}
        : { scopeCloseReached: input.scopeCloseReached }),
    }).pipe(Effect.map(ProviderAdapterRegistry.layerSingle)),
  );
  const layerConfiguredMcpRegistry =
    input.pauseResolve === undefined
      ? layerTestMcpRegistry
      : layerPausingMcpRegistry(input.pauseResolve);
  const layerProviderEventIngestorTest = ProviderEventIngestor.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerConfiguredEventSink,
        IdAllocator.layer,
        layerTestStores,
        ThreadCommandExecutor.layer,
        ServerConfig.layerTest(process.cwd(), { prefix: "session-manager-ingest-" }).pipe(
          Layer.provide(NodeServices.layer),
        ),
        Layer.mock(GitVcsDriver.GitVcsDriver)({
          resolveBranchName: () => Effect.succeed(null),
        }),
      ),
    ),
  );
  const layerConfiguredProjectionStore =
    input.afterGetThreadRecords === undefined && input.beforeGetThreadRecords === undefined
      ? layerTestStores
      : Layer.effect(
          ProjectionStore.ProjectionStoreV2,
          Effect.gen(function* () {
            const delegate = yield* ProjectionStore.ProjectionStoreV2;
            const eventSink = yield* EventSink.EventSinkV2;
            return ProjectionStore.ProjectionStoreV2.of({
              ...delegate,
              getThreadRecords: (threadId, fields, filter) =>
                (input.beforeGetThreadRecords?.({ fields }) ?? Effect.void).pipe(
                  Effect.andThen(delegate.getThreadRecords(threadId, fields, filter)),
                  Effect.tap(
                    () =>
                      input.afterGetThreadRecords?.({
                        threadId,
                        fields,
                        ...(filter === undefined ? {} : { filter }),
                        eventSink,
                      }) ?? Effect.void,
                  ),
                ),
            });
          }),
        ).pipe(Layer.provide(Layer.merge(layerTestStores, layerConfiguredEventSink)));
  return Layer.mergeAll(
    layerTestStores,
    EffectOutbox.layer.pipe(Layer.provide(layerTestDatabase)),
    layerConfiguredEventSink,
    IdAllocator.layer,
    layerConfiguredMcpRegistry,
    McpProviderSessions.layer,
    ProviderSessionManager.layerWithOptions({
      ...(input.idleTimeoutMs === undefined ? {} : { idleTimeoutMs: input.idleTimeoutMs }),
      ...(input.subagentIdleTimeoutMs === undefined
        ? {}
        : { subagentIdleTimeoutMs: input.subagentIdleTimeoutMs }),
      ...(input.memoryPressureCheckIntervalMs === undefined
        ? {}
        : { memoryPressureCheckIntervalMs: input.memoryPressureCheckIntervalMs }),
      readMemoryPressure: input.readMemoryPressure ?? Effect.succeed(null),
      ...(input.hasExtraLiveProcesses === undefined
        ? {}
        : { hasExtraLiveProcesses: input.hasExtraLiveProcesses }),
      ...(input.maxIdlePinMs === undefined ? {} : { maxIdlePinMs: input.maxIdlePinMs }),
    }).pipe(
      Layer.provide(
        Layer.mergeAll(
          layerRegistry.pipe(Layer.provideMerge(McpProviderSessions.layer)),
          CommandOutputHub.layer.pipe(
            Layer.provide(Layer.merge(layerConfiguredEventSink, layerTestStores)),
          ),
          layerConfiguredEventSink,
          IdAllocator.layer,
          layerProviderEventIngestorTest,
          layerConfiguredMcpRegistry,
          layerConfiguredProjectionStore,
          ...(input.serverSettingsLayer === undefined ? [] : [input.serverSettingsLayer]),
          ...(input.projectServiceLayer === undefined ? [] : [input.projectServiceLayer]),
          ...(input.sharedSkillsOff === undefined
            ? []
            : [
                Layer.mock(SharedSkills.SharedSkills)({
                  switchedOff: Effect.succeed(input.sharedSkillsOff),
                }),
              ]),
        ),
      ),
    ),
  ).pipe(Layer.provide(NodeServices.layer));
}

const fakeHttpServer = HttpServer.HttpServer.of({
  address: NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", 43123),
  serve: (() => Effect.void) as HttpServer.HttpServer["Service"]["serve"],
});

const fakeEnvironment = ServerEnvironment.ServerEnvironment.of({
  getEnvironmentId: Effect.succeed(EnvironmentId.make("environment-provider-session-manager")),
  getDescriptor: Effect.die("unused"),
});

const layerTestMcpRegistry = Layer.effect(
  McpSessionRegistry.McpSessionRegistry,
  McpSessionRegistry.__testing.make(),
).pipe(
  Layer.provide(Layer.succeed(HttpServer.HttpServer, fakeHttpServer)),
  Layer.provide(Layer.succeed(ServerEnvironment.ServerEnvironment, fakeEnvironment)),
  Layer.provide(NodeServices.layer),
);

const layerPausingMcpRegistry = (pause: {
  readonly armed: Ref.Ref<boolean>;
  readonly paused: Deferred.Deferred<void>;
}) =>
  Layer.effect(
    McpSessionRegistry.McpSessionRegistry,
    Effect.gen(function* () {
      const delegate = yield* McpSessionRegistry.McpSessionRegistry;
      return McpSessionRegistry.McpSessionRegistry.of({
        ...delegate,
        resolve: (rawToken) =>
          Ref.getAndSet(pause.armed, false).pipe(
            Effect.flatMap((armed) =>
              armed
                ? Deferred.succeed(pause.paused, undefined).pipe(Effect.andThen(Effect.never))
                : delegate.resolve(rawToken),
            ),
          ),
      });
    }),
  ).pipe(Layer.provide(layerTestMcpRegistry));

function makeBrowserAccessProject(projectId: ProjectId): Project {
  return {
    id: projectId,
    title: "Browser access project",
    workspaceRoot: process.cwd(),
    repositoryIdentity: null,
    faviconPath: null,
    projectIcon: null,
    defaultModelSelection: null,
    defaultThreadEnvMode: null,
    autoPull: false,
    scripts: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    deletedAt: null,
  };
}

// Every settings read fails, as when the secret store can't be read.
const unreadableSettings = (layer: ReturnType<typeof ServerSettings.layerTest>) =>
  Layer.effect(
    ServerSettings.ServerSettingsService,
    Effect.gen(function* () {
      const service = yield* ServerSettings.ServerSettingsService;
      return ServerSettings.ServerSettingsService.of({
        ...service,
        getSettings: Effect.fail(
          new ServerSettingsError({ settingsPath: "settings.json", operation: "read-secret" }),
        ),
      });
    }),
  ).pipe(Layer.provide(layer));

function runBrowserAccessScenario(input: {
  readonly enableAgentBrowserAccess: boolean;
  readonly projectOverride: boolean;
  readonly deviceOverride?: boolean;
  readonly enableAgentDeviceAccess?: boolean;
  readonly enableDeviceSupport?: boolean;
  readonly createThread?: boolean;
  readonly projectExists?: boolean;
  readonly hostPlatform?: NodeJS.Platform;
  readonly toolOverrides?: ThreadToolOverrides;
  readonly settingsUnreadable?: boolean;
  readonly mcpServers?: ServerSettingsType["mcpServers"];
  readonly projectMcpServers?: McpServerProjectOverrides;
  readonly driver?: ProviderDriverKind;
  readonly sharedSkillsOff?: ReadonlyArray<string>;
}) {
  return Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const mcpConfigs = yield* Ref.make<
      ReadonlyArray<McpProviderSession.McpProviderSessionConfig | undefined>
    >([]);
    const projectId = ProjectId.make("project-provider-session-manager-browser-access");
    const threadId = ThreadId.make("thread-provider-session-manager-browser-access");
    const layerProjectService = Layer.mock(ProjectService.ProjectService)({
      getById: (requestedProjectId) =>
        Effect.succeed(
          input.projectExists === false
            ? Option.none()
            : Option.some(makeBrowserAccessProject(requestedProjectId)),
        ),
    });

    yield* Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const now = yield* DateTime.now;
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });
      if (input.createThread !== false) {
        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({
              idAllocator,
              threadId,
              now,
              projectId,
              ...(input.toolOverrides ? { toolOverrides: input.toolOverrides } : {}),
            }),
          ],
        });
      }
      yield* manager
        .open({ threadId, providerSessionId, modelSelection, runtimePolicy })
        .pipe(Effect.ignore);
    }).pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 1_000,
          mcpConfigs,
          ...(input.driver === undefined ? {} : { driver: input.driver }),
          ...(input.sharedSkillsOff === undefined
            ? {}
            : { sharedSkillsOff: input.sharedSkillsOff }),
          projectServiceLayer: layerProjectService,
          serverSettingsLayer: (input.settingsUnreadable === true
            ? unreadableSettings
            : (layer: ReturnType<typeof ServerSettings.layerTest>) => layer)(
            ServerSettings.layerTest({
              enableAgentBrowserAccess: input.enableAgentBrowserAccess,
              ...(input.mcpServers === undefined ? {} : { mcpServers: input.mcpServers }),
              ...(input.enableAgentDeviceAccess === undefined
                ? {}
                : { enableAgentDeviceAccess: input.enableAgentDeviceAccess }),
              ...(input.enableDeviceSupport === undefined
                ? {}
                : { enableDeviceSupport: input.enableDeviceSupport }),
              projectSettingsOverrides: {
                [projectId]: {
                  enableAgentBrowserAccess: input.projectOverride,
                  ...(input.deviceOverride === undefined
                    ? {}
                    : { enableAgentDeviceAccess: input.deviceOverride }),
                  ...(input.projectMcpServers === undefined
                    ? {}
                    : { mcpServers: input.projectMcpServers }),
                },
              },
            }),
          ),
        }),
      ),
    );

    return (yield* Ref.get(mcpConfigs))[0];
  }).pipe(Effect.provideService(HostProcess.Platform, input.hostPlatform ?? "darwin"));
}

function makePendingRuntimeRequestEvents(input: {
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly threadId: ThreadId;
  readonly providerSessionId: ProviderSessionId;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly now: DateTime.Utc;
}) {
  return Effect.gen(function* () {
    const requestId = yield* input.idAllocator.allocate.runtimeRequest({
      driver: CODEX_DRIVER,
      nativeRequestId: "pending-approval",
    });
    const nodeId = input.idAllocator.derive.approvalNode({ requestId });
    const node = {
      id: nodeId,
      threadId: input.threadId,
      runId: null,
      parentNodeId: null,
      rootNodeId: nodeId,
      kind: "approval_request" as const,
      status: "waiting" as const,
      countsForRun: false,
      providerThreadId: input.providerThread.id,
      providerTurnId: null,
      nativeItemRef: null,
      runtimeRequestId: requestId,
      checkpointScopeId: null,
      startedAt: input.now,
      completedAt: null,
    };
    const request = {
      id: requestId,
      nodeId,
      providerTurnId: null,
      nativeRequestRef: {
        driver: CODEX_DRIVER,
        nativeId: "pending-approval",
        strength: "strong" as const,
      },
      kind: "command" as const,
      status: "pending" as const,
      responseCapability: {
        type: "live" as const,
        providerSessionId: input.providerSessionId,
      },
      createdAt: input.now,
      resolvedAt: null,
    };
    const turnItem = {
      id: input.idAllocator.derive.approvalTurnItem({ requestId }),
      threadId: input.threadId,
      runId: null,
      nodeId,
      providerThreadId: input.providerThread.id,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "waiting" as const,
      title: null,
      startedAt: input.now,
      completedAt: null,
      updatedAt: input.now,
      type: "approval_request" as const,
      requestId,
      requestKind: "command" as const,
    };
    const events = [
      {
        id: yield* input.idAllocator.allocate.event({
          threadId: input.threadId,
          providerSessionId: input.providerSessionId,
        }),
        type: "node.updated" as const,
        threadId: input.threadId,
        nodeId,
        driver: CODEX_DRIVER,
        occurredAt: input.now,
        payload: node,
      },
      {
        id: yield* input.idAllocator.allocate.event({
          threadId: input.threadId,
          providerSessionId: input.providerSessionId,
        }),
        type: "runtime-request.updated" as const,
        threadId: input.threadId,
        nodeId,
        driver: CODEX_DRIVER,
        occurredAt: input.now,
        payload: request,
      },
      {
        id: yield* input.idAllocator.allocate.event({
          threadId: input.threadId,
          providerSessionId: input.providerSessionId,
        }),
        type: "turn-item.updated" as const,
        threadId: input.threadId,
        nodeId,
        driver: CODEX_DRIVER,
        occurredAt: input.now,
        payload: turnItem,
      },
    ] satisfies ReadonlyArray<OrchestrationV2DomainEvent>;
    const providerEvents = [
      {
        type: "runtime_request.updated" as const,
        driver: CODEX_DRIVER,
        threadId: input.threadId,
        runtimeRequest: request,
      },
      {
        type: "node.updated" as const,
        driver: CODEX_DRIVER,
        node,
      },
      {
        type: "turn_item.updated" as const,
        driver: CODEX_DRIVER,
        turnItem,
      },
    ] satisfies ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>;
    return { events, providerEvents, requestId, nodeId };
  });
}

it.effect("ProviderSessionManagerV2 opens independent sessions concurrently", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const openStartedCount = yield* Ref.make(0);
    const firstOpenStarted = yield* Deferred.make<void>();
    const secondOpenStarted = yield* Deferred.make<void>();
    const releaseOpens = yield* Deferred.make<void>();
    const beforeOpen = () =>
      Effect.gen(function* () {
        const openNumber = yield* Ref.modify(openStartedCount, (count) => [count + 1, count + 1]);
        yield* Deferred.succeed(openNumber === 1 ? firstOpenStarted : secondOpenStarted, undefined);
        yield* Deferred.await(releaseOpens);
      });

    const effect = Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const now = yield* DateTime.now;
      const firstThreadId = ThreadId.make("thread-provider-session-manager-concurrent-a");
      const secondThreadId = ThreadId.make("thread-provider-session-manager-concurrent-b");
      const firstProviderSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId: firstThreadId,
      });
      const secondProviderSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId: secondThreadId,
      });

      yield* eventSink.write({
        events: [
          yield* makeThreadCreatedEvent({ idAllocator, threadId: firstThreadId, now }),
          yield* makeThreadCreatedEvent({ idAllocator, threadId: secondThreadId, now }),
        ],
      });
      const firstFiber = yield* manager
        .open({
          threadId: firstThreadId,
          providerSessionId: firstProviderSessionId,
          modelSelection,
          runtimePolicy,
        })
        .pipe(Effect.forkScoped);
      yield* Deferred.await(firstOpenStarted);
      const secondFiber = yield* manager
        .open({
          threadId: secondThreadId,
          providerSessionId: secondProviderSessionId,
          modelSelection,
          runtimePolicy,
        })
        .pipe(Effect.forkScoped);

      yield* Deferred.await(secondOpenStarted);
      assert.equal(yield* Ref.get(openStartedCount), 2);
      yield* Deferred.succeed(releaseOpens, undefined);
      const [firstRuntime, secondRuntime] = yield* Effect.all([
        Fiber.join(firstFiber),
        Fiber.join(secondFiber),
      ]);
      assert.notStrictEqual(firstRuntime, secondRuntime);
      assert.equal((yield* Ref.get(state)).openCount, 2);
    });

    yield* effect.pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 60_000,
          beforeOpen,
        }),
      ),
    );
  }),
);

it.effect("ProviderSessionManagerV2 closes every live session for a provider instance", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const eventStreamsEnded = yield* Queue.unbounded<ProviderSessionId>();
    const effect = Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const now = yield* DateTime.now;
      const firstThreadId = ThreadId.make("thread-provider-session-manager-logout-a");
      const secondThreadId = ThreadId.make("thread-provider-session-manager-logout-b");
      const firstProviderSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId: firstThreadId,
      });
      const secondProviderSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId: secondThreadId,
      });

      yield* eventSink.write({
        events: [
          yield* makeThreadCreatedEvent({ idAllocator, threadId: firstThreadId, now }),
          yield* makeThreadCreatedEvent({ idAllocator, threadId: secondThreadId, now }),
        ],
      });
      yield* manager.open({
        threadId: firstThreadId,
        providerSessionId: firstProviderSessionId,
        modelSelection,
        runtimePolicy,
      });
      yield* manager.open({
        threadId: secondThreadId,
        providerSessionId: secondProviderSessionId,
        modelSelection,
        runtimePolicy,
      });

      yield* manager.closeInstance(modelSelection.instanceId);

      assert.isTrue(Option.isNone(yield* manager.get(firstProviderSessionId)));
      assert.isTrue(Option.isNone(yield* manager.get(secondProviderSessionId)));
      assert.equal((yield* Ref.get(state)).closeCount, 2);
      // As in Claude and Codex, the adapter can leave its event queue open.
      const ended = [yield* Queue.take(eventStreamsEnded), yield* Queue.take(eventStreamsEnded)];
      assert.sameMembers(ended, [firstProviderSessionId, secondProviderSessionId]);
    });

    yield* effect.pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 60_000,
          eventStreamsEnded,
        }),
      ),
    );
  }),
);

it.effect("ProviderSessionManagerV2 closes only the idle sessions after a credential change", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const startTurnReached = yield* Deferred.make<void>();
    yield* Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const busyThreadId = ThreadId.make("thread-provider-session-manager-credential-busy");
      const idleThreadId = ThreadId.make("thread-provider-session-manager-credential-idle");
      const busySessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId: busyThreadId,
      });
      const idleSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId: idleThreadId,
      });
      yield* eventSink.write({
        events: [
          yield* makeThreadCreatedEvent({ idAllocator, threadId: busyThreadId, now }),
          yield* makeThreadCreatedEvent({ idAllocator, threadId: idleThreadId, now }),
        ],
      });
      const busy = yield* manager.open({
        threadId: busyThreadId,
        providerSessionId: busySessionId,
        modelSelection,
        runtimePolicy,
      });
      yield* manager.open({
        threadId: idleThreadId,
        providerSessionId: idleSessionId,
        modelSelection,
        runtimePolicy,
      });
      const runId = idAllocator.derive.run({ threadId: busyThreadId, ordinal: 1 });
      yield* busy
        .startTurn({
          appThread: (yield* projectionStore.getThreadProjection(busyThreadId)).thread,
          threadId: busyThreadId,
          runId,
          runOrdinal: 1,
          providerTurnOrdinal: 1,
          attemptId: idAllocator.derive.runAttempt({ runId, attemptOrdinal: 1 }),
          rootNodeId: idAllocator.derive.rootNode({ runId }),
          providerThread: makeProviderThread({
            idAllocator,
            threadId: busyThreadId,
            providerSessionId: busySessionId,
            now,
          }),
          message: {
            createdBy: "user",
            creationSource: "web",
            messageId: yield* idAllocator.allocate.message({ threadId: busyThreadId, ordinal: 1 }),
            text: "still running when the key changes",
            attachments: [],
          },
          modelSelection,
          runtimePolicy,
        })
        .pipe(Effect.forkChild);
      yield* Deferred.await(startTurnReached);

      yield* manager.closeIdleInstance!(modelSelection.instanceId);

      assert.isTrue(Option.isSome(yield* manager.get(busySessionId)));
      assert.isTrue(Option.isNone(yield* manager.get(idleSessionId)));
      assert.equal((yield* Ref.get(state)).closeCount, 1);
    }).pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 60_000,
          startTurn: Deferred.succeed(startTurnReached, undefined).pipe(
            Effect.andThen(Effect.never),
          ),
        }),
      ),
    );
  }),
);

it.effect.each(["startTurn", "compactThread"] as const)(
  "ProviderSessionManagerV2 starts nothing on an ended program, and keeps one that started (%s)",
  (method) =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const starts = yield* Ref.make(0);
      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make(`thread-provider-session-manager-ended-${method}`);
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });
        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });
        const open = manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });
        const runId = idAllocator.derive.run({ threadId, ordinal: 1 });
        const turn = {
          appThread: (yield* projectionStore.getThreadProjection(threadId)).thread,
          threadId,
          runId,
          runOrdinal: 1,
          providerTurnOrdinal: 1,
          attemptId: idAllocator.derive.runAttempt({ runId, attemptOrdinal: 1 }),
          rootNodeId: idAllocator.derive.rootNode({ runId }),
          providerThread: makeProviderThread({ idAllocator, threadId, providerSessionId, now }),
          message: {
            createdBy: "user" as const,
            creationSource: "web" as const,
            messageId: yield* idAllocator.allocate.message({ threadId, ordinal: 1 }),
            text: "sent as the key changes",
            attachments: [],
          },
          modelSelection,
          runtimePolicy,
        };
        const ended = yield* open;
        yield* manager.closeIdleInstance!(modelSelection.instanceId);
        assert.isTrue(Exit.isFailure(yield* Effect.exit(ended[method]!(turn))));
        assert.equal(yield* Ref.get(starts), 0);

        const running = yield* open;
        yield* running[method]!(turn);
        assert.equal(yield* Ref.get(starts), 1);
        yield* manager.closeIdleInstance!(modelSelection.instanceId);
        assert.isTrue(yield* manager.isLive(providerSessionId));
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 60_000,
            startTurn: Ref.update(starts, (count) => count + 1),
          }),
        ),
      );
    }),
);

it.effect(
  "ProviderSessionManagerV2 keeps an idle session's background work after a credential change",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const pending = yield* Ref.make(true);
      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread-provider-session-manager-credential-background");
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });
        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });
        yield* manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });

        yield* manager.closeIdleInstance!(modelSelection.instanceId);
        assert.isTrue(Option.isSome(yield* manager.get(providerSessionId)));
        assert.equal((yield* Ref.get(state)).closeCount, 0);

        // Once the work ends, the next change restarts it with the new key.
        yield* Ref.set(pending, false);
        yield* manager.closeIdleInstance!(modelSelection.instanceId);
        assert.isTrue(Option.isNone(yield* manager.get(providerSessionId)));
        assert.equal((yield* Ref.get(state)).closeCount, 1);
      }).pipe(
        Effect.provide(
          layerTest({ state, idleTimeoutMs: 60_000, hasPendingBackgroundWork: Ref.get(pending) }),
        ),
      );
    }),
);

it.effect("ProviderSessionManagerV2 records provider session and turn metrics", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const effect = Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread-provider-session-manager-metrics");
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });
      const providerThread = makeProviderThread({ idAllocator, threadId, providerSessionId, now });
      const runId = idAllocator.derive.run({ threadId, ordinal: 1 });
      yield* eventSink.write({
        events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
      });

      const runtime = yield* manager.open({
        threadId,
        providerSessionId,
        modelSelection,
        runtimePolicy,
      });
      yield* runtime.startTurn({
        appThread: (yield* projectionStore.getThreadProjection(threadId)).thread,
        threadId,
        runId,
        runOrdinal: 1,
        providerTurnOrdinal: 1,
        attemptId: idAllocator.derive.runAttempt({ runId, attemptOrdinal: 1 }),
        rootNodeId: idAllocator.derive.rootNode({ runId }),
        providerThread,
        message: {
          createdBy: "user",
          creationSource: "web",
          messageId: yield* idAllocator.allocate.message({ threadId, ordinal: 1 }),
          text: "hello",
          attachments: [],
        },
        modelSelection,
        runtimePolicy,
      });
      yield* runtime.interruptTurn({
        providerThread,
        providerTurnId: idAllocator.derive.providerTurn({
          driver: CODEX_DRIVER,
          nativeTurnId: "native-turn",
        }),
      });
      yield* manager.close(providerSessionId);

      const snapshots = yield* Metric.snapshot;
      const has = (id: string, attributes: Readonly<Record<string, string>>) =>
        snapshots.some(
          (snapshot) =>
            snapshot.id === id &&
            Object.entries(attributes).every(
              ([key, value]) => snapshot.attributes?.[key] === value,
            ),
        );
      assert.isTrue(
        has("t3_provider_sessions_total", {
          provider: "codex",
          operation: "open",
          outcome: "success",
        }),
      );
      assert.isTrue(
        has("t3_provider_sessions_total", {
          provider: "codex",
          operation: "release",
          reason: "manual_shutdown",
          outcome: "success",
        }),
      );
      assert.isTrue(
        has("t3_provider_turns_total", {
          provider: "codex",
          operation: "send",
          modelFamily: "gpt",
          outcome: "success",
        }),
      );
      assert.isTrue(has("t3_provider_turn_duration", { provider: "codex", operation: "send" }));
      assert.isTrue(
        has("t3_provider_turns_total", {
          provider: "codex",
          operation: "interrupt",
          outcome: "success",
        }),
      );
    });

    yield* effect.pipe(
      Effect.provide(layerTest({ state, idleTimeoutMs: 60_000 })),
      // A private registry keeps other tests' provider metrics out of the assertions.
      Effect.provideService(Metric.MetricRegistry, new Map()),
    );
  }),
);

it.effect("ProviderSessionManagerV2 opens a duplicate session only once", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const openStartedCount = yield* Ref.make(0);
    const firstOpenStarted = yield* Deferred.make<void>();
    const releaseOpen = yield* Deferred.make<void>();
    const beforeOpen = () =>
      Ref.updateAndGet(openStartedCount, (count) => count + 1).pipe(
        Effect.tap(() => Deferred.succeed(firstOpenStarted, undefined)),
        Effect.andThen(Deferred.await(releaseOpen)),
      );

    const effect = Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread-provider-session-manager-single-flight");
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });
      const open = manager.open({
        threadId,
        providerSessionId,
        modelSelection,
        runtimePolicy,
      });

      yield* eventSink.write({
        events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
      });
      const firstFiber = yield* open.pipe(Effect.forkScoped);
      yield* Deferred.await(firstOpenStarted);
      const secondFiber = yield* open.pipe(Effect.forkScoped);
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      assert.equal(yield* Ref.get(openStartedCount), 1);

      yield* Deferred.succeed(releaseOpen, undefined);
      const [firstRuntime, secondRuntime] = yield* Effect.all([
        Fiber.join(firstFiber),
        Fiber.join(secondFiber),
      ]);
      assert.strictEqual(firstRuntime, secondRuntime);
      assert.equal((yield* Ref.get(state)).openCount, 1);
    });

    yield* effect.pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 60_000,
          beforeOpen,
        }),
      ),
    );
  }),
);

it.effect(
  "ProviderSessionManagerV2 starts a thread's session without its last agent's OOM kill",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const owner = ThreadId.make("thread-provider-session-manager-oom-owner");
      const joiner = ThreadId.make("thread-provider-session-manager-oom-joiner");
      // Both threads' previous agents were OOM-killed. A new session may run
      // without a scope (Cursor, OpenCode, a shared Codex session), so it must
      // not inherit that answer.
      const oomKilledThreads = new Set<string>([owner, joiner]);
      const agentScope = {
        ...AgentScope.defaultValue(),
        oomKilled: (id: string) => Effect.sync(() => oomKilledThreads.has(id)),
        clear: (id: string) => Effect.sync(() => void oomKilledThreads.delete(id)),
      };

      const effect = Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const now = yield* DateTime.now;
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId: owner,
        });
        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({ idAllocator, threadId: owner, now }),
            yield* makeThreadCreatedEvent({ idAllocator, threadId: joiner, now }),
          ],
        });
        yield* manager.open({ threadId: owner, providerSessionId, modelSelection, runtimePolicy });
        assert.isFalse(yield* agentScope.oomKilled(owner));

        yield* manager.open({ threadId: joiner, providerSessionId, modelSelection, runtimePolicy });
        assert.isFalse(yield* agentScope.oomKilled(joiner));

        // Reopening a session the thread already uses keeps its answer.
        oomKilledThreads.add(owner);
        yield* manager.open({ threadId: owner, providerSessionId, modelSelection, runtimePolicy });
        assert.isTrue(yield* agentScope.oomKilled(owner));
        assert.equal((yield* Ref.get(state)).openCount, 1);
      });

      yield* effect.pipe(
        Effect.provide(layerTest({ state, idleTimeoutMs: 60_000 })),
        Effect.provideService(AgentScope, agentScope),
      );
    }),
);

it.effect("ProviderSessionManagerV2 cleans up an open interrupted mid-handshake", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const mcpConfigs = yield* Ref.make<
      ReadonlyArray<McpProviderSession.McpProviderSessionConfig | undefined>
    >([]);
    const handshakeStarted = yield* Deferred.make<void>();
    const holdHandshake = yield* Ref.make(true);
    const stoppedServersOf: Array<string | undefined> = [];
    const relayedFor: Array<string | null> = [];
    const effect = Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const registry = yield* McpSessionRegistry.McpSessionRegistry;
      const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread-provider-session-manager-interrupted-open");
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });
      yield* eventSink.write({
        events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
      });

      const opening = yield* manager
        .open({ threadId, providerSessionId, modelSelection, runtimePolicy })
        .pipe(Effect.forkScoped);
      yield* Deferred.await(handshakeStarted);
      const issued = (yield* Ref.get(mcpConfigs)).at(-1);
      const token = issued?.authorizationHeader.replace(/^Bearer\s+/, "");
      assert.isDefined(token);
      assert.isDefined(yield* registry.resolve(token!));

      yield* issued!.relayCommands!(issued!, { cwd: "/", environment: {} });
      assert.deepEqual(relayedFor, [(yield* projectionStore.getThread(threadId)).projectId]);

      // A Stop while the provider is still starting.
      yield* Fiber.interrupt(opening);

      // The process started for this open is stopped, and the credential minted
      // for it revoked.
      assert.equal((yield* Ref.get(state)).closeCount, 1);
      assert.isUndefined(yield* registry.resolve(token!));
      assert.isUndefined(yield* mcpSessions.read(threadId));
      assert.isTrue(Option.isNone(yield* manager.get(providerSessionId)));

      // Nothing of the interrupted open is left behind: the next open starts a
      // fresh process with a fresh credential that a later release revokes,
      // which a leaked reservation would prevent.
      yield* Ref.set(holdHandshake, false);
      yield* manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });
      const replacement = (yield* Ref.get(mcpConfigs)).at(-1);
      const replacementToken = replacement?.authorizationHeader.replace(/^Bearer\s+/, "");
      assert.isDefined(replacementToken);
      assert.notEqual(replacementToken, token);
      const projection = yield* projectionStore.getThreadProjection(threadId);
      assert.equal(projection.providerSessions.at(-1)?.status, "ready");

      yield* manager.close(providerSessionId);
      assert.isUndefined(yield* registry.resolve(replacementToken!));
      // The command servers T3 started for each of them end too.
      assert.deepEqual(stoppedServersOf, [
        issued!.providerSessionId,
        replacement!.providerSessionId,
      ]);
    });

    yield* effect.pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 60_000,
          mcpConfigs,
          beforeOpen: () =>
            Ref.get(holdHandshake).pipe(
              Effect.flatMap((hold) =>
                hold
                  ? Deferred.succeed(handshakeStarted, undefined).pipe(Effect.andThen(Effect.never))
                  : Effect.void,
              ),
            ),
          // The process is spawned before the handshake that is interrupted.
          spawnBeforeOpen: true,
        }).pipe(
          Layer.provide(
            Layer.mock(CommandRelay.CommandRelay)({
              relay: (session, _host, projectId) =>
                Effect.sync(() => relayedFor.push(projectId)).pipe(Effect.as(session)),
              close: (_threadId, credentialId) =>
                Effect.sync(() => {
                  stoppedServersOf.push(credentialId);
                }),
            }),
          ),
        ),
      ),
    );
  }),
);

it.effect(
  "ProviderSessionManagerV2 stops relayed command servers when tools change or a shared thread unloads",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const settings = yield* ServerSettings.ServerSettingsService.pipe(
        Effect.provide(ServerSettings.layerTest()),
      );
      const closedCalls: Array<{ readonly threadId: string; readonly credentialId?: string }> = [];
      const stdioServer = {
        enabled: true,
        transport: {
          type: "stdio" as const,
          command: "npx",
          args: ["docs-mcp"],
          env: [],
        },
      };
      const effect = Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread-shared-relay-cleanup");
        const peerThreadId = ThreadId.make("thread-shared-relay-peer");
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });
        for (const id of [threadId, peerThreadId]) {
          yield* eventSink.write({
            events: [yield* makeThreadCreatedEvent({ idAllocator, threadId: id, now })],
          });
        }
        yield* settings.updateSettings({ mcpServers: { docs: stdioServer } });
        yield* manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });
        // Attach a peer thread so detaching `threadId` does not release the shared runtime.
        yield* manager.open({
          threadId: peerThreadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        const initialSession = yield* mcpSessions.read(threadId);
        assert.isDefined(initialSession);
        assert.equal(initialSession!.tools?.servers.length, 1);

        // Turn off the last stdio MCP server and re-open the thread on the shared runtime.
        yield* settings.updateSettings({
          mcpServers: { docs: { ...stdioServer, enabled: false } },
        });
        yield* manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });
        assert.isTrue(
          closedCalls.some((call) => call.threadId === threadId),
          "expected CommandRelay.close when stdio MCP server was disabled on a shared runtime",
        );

        // Detaching a thread on a shared runtime must also close its relayed command servers.
        closedCalls.length = 0;
        yield* manager.detach({ providerSessionId, threadId, detail: "Idle unload test." });
        assert.isTrue(
          closedCalls.some((call) => call.threadId === threadId),
          "expected CommandRelay.close when a thread is detached from a shared runtime",
        );
      });
      yield* effect.pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 60_000,
            capabilities: CodexCapabilities,
            serverSettingsLayer: Layer.succeed(ServerSettings.ServerSettingsService, settings),
          }).pipe(
            Layer.provide(
              Layer.mock(CommandRelay.CommandRelay)({
                relay: (session) => Effect.succeed(session),
                close: (threadId, credentialId) =>
                  Effect.sync(() => {
                    closedCalls.push({
                      threadId,
                      ...(credentialId === undefined ? {} : { credentialId }),
                    });
                  }),
              }),
            ),
          ),
        ),
      );
    }),
);

it.effect("ProviderSessionManagerV2 cleans up an open stopped before the program starts", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const mcpConfigs = yield* Ref.make<
      ReadonlyArray<McpProviderSession.McpProviderSessionConfig | undefined>
    >([]);
    const armed = yield* Ref.make(true);
    const clearing = yield* Deferred.make<void>();
    // On Linux this asks systemd about the thread's last agent, which takes a while when busy.
    const agentScope = {
      ...AgentScope.defaultValue(),
      clear: () =>
        Ref.getAndSet(armed, false).pipe(
          Effect.flatMap((hold) =>
            hold
              ? Deferred.succeed(clearing, undefined).pipe(Effect.andThen(Effect.never))
              : Effect.void,
          ),
        ),
    };
    yield* Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const registry = yield* McpSessionRegistry.McpSessionRegistry;
      const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
      const threadId = ThreadId.make("thread-provider-session-manager-stopped-before-start");
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });
      yield* eventSink.write({
        events: [
          yield* makeThreadCreatedEvent({ idAllocator, threadId, now: yield* DateTime.now }),
        ],
      });
      const input = { threadId, providerSessionId, modelSelection, runtimePolicy };
      const opening = yield* manager.open(input).pipe(Effect.forkScoped);
      yield* Deferred.await(clearing);
      yield* Fiber.interrupt(opening);
      assert.isUndefined(yield* mcpSessions.read(threadId));

      // The next session's credential ends with it.
      yield* manager.open(input);
      const token = (yield* Ref.get(mcpConfigs))
        .at(-1)
        ?.authorizationHeader.replace(/^Bearer\s+/, "");
      assert.isDefined(token);
      yield* manager.close(providerSessionId);
      assert.isUndefined(yield* registry.resolve(token!));
    }).pipe(
      Effect.provide(layerTest({ state, idleTimeoutMs: 60_000, mcpConfigs })),
      Effect.provideService(AgentScope, agentScope),
    );
  }),
);

it.effect("ProviderSessionManagerV2 cleans up an interrupted open whose scope close hangs", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const mcpConfigs = yield* Ref.make<
      ReadonlyArray<McpProviderSession.McpProviderSessionConfig | undefined>
    >([]);
    const handshakeStarted = yield* Deferred.make<void>();
    const scopeCloseReached = yield* Deferred.make<void>();
    const releaseRetry = yield* Deferred.make<void>();
    yield* Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const registry = yield* McpSessionRegistry.McpSessionRegistry;
      const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread-provider-session-manager-interrupted-hung-open");
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });
      yield* eventSink.write({
        events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
      });

      const opening = yield* manager
        .open({ threadId, providerSessionId, modelSelection, runtimePolicy })
        .pipe(Effect.forkChild);
      yield* Deferred.await(handshakeStarted);
      const issued = (yield* Ref.get(mcpConfigs)).at(-1);
      const token = issued?.authorizationHeader.replace(/^Bearer\s+/, "");
      assert.isDefined(token);

      // The interrupt starts cleanup; the scope close then never finishes.
      const interrupter = yield* Fiber.interrupt(opening).pipe(Effect.forkChild);
      yield* Deferred.await(scopeCloseReached);

      // The session cleanup already ran, ahead of the stuck close.
      assert.isUndefined(yield* registry.resolve(token!));
      assert.isUndefined(yield* mcpSessions.read(threadId));
      assert.equal((yield* Ref.get(state)).closeCount, 0);

      // The close is time-boxed, so the interrupter returns and the session's
      // open lock is free for the next open.
      yield* TestClock.adjust("30 seconds");
      yield* Fiber.join(interrupter);
      yield* Deferred.succeed(releaseRetry, undefined);
      yield* manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });
      assert.equal((yield* Ref.get(state)).openCount, 1);

      // Its close hangs as well; release it while the test clock can still move.
      const stopping = yield* manager.shutdown.pipe(Effect.forkChild);
      yield* TestClock.adjust("30 seconds");
      yield* Fiber.join(stopping);
    }).pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 60_000,
          mcpConfigs,
          // The first open hangs in its handshake; the retry completes.
          beforeOpen: () =>
            Deferred.isDone(handshakeStarted).pipe(
              Effect.flatMap((retry) =>
                retry
                  ? Deferred.await(releaseRetry)
                  : Deferred.succeed(handshakeStarted, undefined).pipe(
                      Effect.andThen(Effect.never),
                    ),
              ),
            ),
          spawnBeforeOpen: true,
          hangSessionScopeClose: true,
          scopeCloseReached,
        }),
      ),
    );
  }),
);

it.effect.each(["completed", "interrupted"] as const)(
  "ProviderSessionManagerV2 keeps a session while its baseline waits, then releases it (%s)",
  (outcome) =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread-turn-start-waits-on-baseline");
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });
        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });
        yield* manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });
        const providerThread = makeProviderThread({
          idAllocator,
          threadId,
          providerSessionId,
          now,
          nativeThreadId: `native-${threadId}`,
        });
        const baselineDone = yield* Deferred.make<void>();
        const baselineStarted = yield* Deferred.make<void>();
        const waiting = yield* manager
          .holdForTurnStart(
            { providerSessionId, providerThreadId: providerThread.id, runOrdinal: 1 },
            Deferred.succeed(baselineStarted, undefined).pipe(
              Effect.andThen(Deferred.await(baselineDone)),
            ),
          )
          .pipe(Effect.forkChild);

        yield* Deferred.await(baselineStarted);
        yield* TestClock.adjust("5 seconds");
        assert.isTrue(yield* manager.isLive(providerSessionId));

        if (outcome === "interrupted") yield* Fiber.interrupt(waiting);
        else {
          yield* Deferred.succeed(baselineDone, undefined);
          yield* Fiber.join(waiting);
        }
        yield* TestClock.adjust("2 seconds");
        assert.isFalse(yield* manager.isLive(providerSessionId));
      }).pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 1_000 })));
    }),
);
it.effect("ProviderSessionManagerV2 releases an idle session whose turn start was stopped", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const startTurnReached = yield* Deferred.make<void>();
    yield* Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread-provider-session-manager-stopped-turn-start");
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });
      yield* eventSink.write({
        events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
      });
      const runtime = yield* manager.open({
        threadId,
        providerSessionId,
        modelSelection,
        runtimePolicy,
      });
      const runId = idAllocator.derive.run({ threadId, ordinal: 1 });
      const starting = yield* runtime
        .startTurn({
          appThread: (yield* projectionStore.getThreadProjection(threadId)).thread,
          threadId,
          runId,
          runOrdinal: 1,
          providerTurnOrdinal: 1,
          attemptId: idAllocator.derive.runAttempt({ runId, attemptOrdinal: 1 }),
          rootNodeId: idAllocator.derive.rootNode({ runId }),
          providerThread: makeProviderThread({ idAllocator, threadId, providerSessionId, now }),
          message: {
            createdBy: "user",
            creationSource: "web",
            messageId: yield* idAllocator.allocate.message({ threadId, ordinal: 1 }),
            text: "stopped before the provider accepted it",
            attachments: [],
          },
          modelSelection,
          runtimePolicy,
        })
        .pipe(Effect.forkChild);
      yield* Deferred.await(startTurnReached);

      // Stop lands while the provider is still accepting the turn. No terminal
      // event follows, so the session must count itself idle again.
      yield* Fiber.interrupt(starting);
      yield* TestClock.adjust("2 seconds");
      yield* Effect.yieldNow;
      assert.isTrue(Option.isNone(yield* manager.get(providerSessionId)));
      assert.equal((yield* Ref.get(state)).closeCount, 1);
    }).pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 1000,
          startTurn: Deferred.succeed(startTurnReached, undefined).pipe(
            Effect.andThen(Effect.never),
          ),
        }),
      ),
    );
  }),
);

it.effect(
  "ProviderSessionManagerV2 keeps a shared session busy when another thread's start is stopped early",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const projectId = ProjectId.make("project-provider-session-manager-shared-stopped-start");
      // Blocks the next project read, so a re-attach can be stopped before its
      // start marks the session busy.
      const holdProjectRead = yield* Ref.make(false);
      const projectReadHeld = yield* Deferred.make<void>();
      const projectServiceLayer = Layer.mock(ProjectService.ProjectService)({
        getById: (requestedProjectId) =>
          Ref.get(holdProjectRead).pipe(
            Effect.flatMap((hold) =>
              hold
                ? Deferred.succeed(projectReadHeld, undefined).pipe(Effect.andThen(Effect.never))
                : Effect.succeed(Option.some(makeBrowserAccessProject(requestedProjectId))),
            ),
          ),
      });
      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const now = yield* DateTime.now;
        const threadA = ThreadId.make("thread-provider-session-manager-shared-stopped-a");
        const threadB = ThreadId.make("thread-provider-session-manager-shared-stopped-b");
        const providerSessionId = idAllocator.derive.providerSession({
          providerInstanceId: modelSelection.instanceId,
        });
        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({ idAllocator, threadId: threadA, now, projectId }),
            yield* makeThreadCreatedEvent({ idAllocator, threadId: threadB, now, projectId }),
          ],
        });
        const runtime = yield* manager.open({
          threadId: threadA,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        yield* manager.open({
          threadId: threadB,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        const startTurn = (threadId: ThreadId) =>
          Effect.gen(function* () {
            const runId = idAllocator.derive.run({ threadId, ordinal: 1 });
            return yield* runtime.startTurn({
              appThread: (yield* projectionStore.getThreadProjection(threadId)).thread,
              threadId,
              runId,
              runOrdinal: 1,
              providerTurnOrdinal: 1,
              attemptId: idAllocator.derive.runAttempt({ runId, attemptOrdinal: 1 }),
              rootNodeId: idAllocator.derive.rootNode({ runId }),
              providerThread: makeProviderThread({ idAllocator, threadId, providerSessionId, now }),
              message: {
                createdBy: "user",
                creationSource: "web",
                messageId: yield* idAllocator.allocate.message({ threadId, ordinal: 1 }),
                text: "turn",
                attachments: [],
              },
              modelSelection,
              runtimePolicy,
            });
          });

        // Ending baseline preparation must preserve B's accepted turn.
        yield* manager.holdForTurnStart(
          {
            providerSessionId,
            providerThreadId: makeProviderThread({
              idAllocator,
              threadId: threadB,
              providerSessionId,
              now,
            }).id,
            runOrdinal: 1,
          },
          startTurn(threadB),
        );

        // A detaches, and its next start is stopped while re-attaching, before
        // it marks the session busy.
        yield* manager.detach({ providerSessionId, threadId: threadA });
        yield* Ref.set(holdProjectRead, true);
        const startingA = yield* startTurn(threadA).pipe(Effect.forkChild);
        yield* Deferred.await(projectReadHeld);
        yield* Fiber.interrupt(startingA);

        // B's running turn keeps the session busy past the idle timeout.
        yield* TestClock.adjust("2 seconds");
        yield* Effect.yieldNow;
        assert.isTrue(Option.isSome(yield* manager.get(providerSessionId)));
        assert.equal((yield* Ref.get(state)).closeCount, 0);
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 1000,
            projectServiceLayer,
            serverSettingsLayer: ServerSettings.layerTest({
              projectSettingsOverrides: { [projectId]: { enableAgentBrowserAccess: true } },
            }),
          }),
        ),
      );
    }),
);

it.effect(
  "ProviderSessionManagerV2 keeps a shared session busy when a stopped start still ends its turn",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      // A's adapter start installs its turn, then is stopped mid-request; like
      // OpenCode2, the adapter still ends that turn with turn.terminal later.
      const holdStart = yield* Ref.make(false);
      const startHeld = yield* Deferred.make<void>();
      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const now = yield* DateTime.now;
        const threadA = ThreadId.make("thread-provider-session-manager-stopped-ended-a");
        const threadB = ThreadId.make("thread-provider-session-manager-stopped-ended-b");
        const providerSessionId = idAllocator.derive.providerSession({
          providerInstanceId: modelSelection.instanceId,
        });
        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({ idAllocator, threadId: threadA, now }),
            yield* makeThreadCreatedEvent({ idAllocator, threadId: threadB, now }),
          ],
        });
        const runtime = yield* manager.open({
          threadId: threadA,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        yield* manager.open({
          threadId: threadB,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        const providerThreadOf = (threadId: ThreadId) =>
          makeProviderThread({
            idAllocator,
            threadId,
            providerSessionId,
            now,
            nativeThreadId: `native-${threadId}`,
          });
        const startTurn = (threadId: ThreadId) =>
          Effect.gen(function* () {
            const runId = idAllocator.derive.run({ threadId, ordinal: 1 });
            return yield* runtime.startTurn({
              appThread: (yield* projectionStore.getThreadProjection(threadId)).thread,
              threadId,
              runId,
              runOrdinal: 1,
              providerTurnOrdinal: 1,
              attemptId: idAllocator.derive.runAttempt({ runId, attemptOrdinal: 1 }),
              rootNodeId: idAllocator.derive.rootNode({ runId }),
              providerThread: providerThreadOf(threadId),
              message: {
                createdBy: "user",
                creationSource: "web",
                messageId: yield* idAllocator.allocate.message({ threadId, ordinal: 1 }),
                text: "turn",
                attachments: [],
              },
              modelSelection,
              runtimePolicy,
            });
          });

        // B's turn is accepted and still running.
        yield* startTurn(threadB);

        // A's start is stopped after the adapter began the turn.
        yield* Ref.set(holdStart, true);
        const startingA = yield* startTurn(threadA).pipe(Effect.forkChild);
        yield* Deferred.await(startHeld);
        yield* Fiber.interrupt(startingA);

        // The adapter ends A's turn anyway.
        const queue = (yield* Ref.get(state)).eventQueues.get(String(providerSessionId));
        assert.isDefined(queue);
        yield* Queue.offer(queue!, {
          type: "turn.terminal",
          driver: CODEX_DRIVER,
          providerThreadId: providerThreadOf(threadA).id,
          providerTurnId: idAllocator.derive.providerTurn({
            driver: CODEX_DRIVER,
            nativeTurnId: "native-turn-stopped-a",
          }),
          runOrdinal: 1,
          status: "completed",
          failure: null,
          threadDisposition: "reusable",
        });

        // B's running turn keeps the session busy past the idle timeout.
        yield* TestClock.adjust("2 seconds");
        yield* Effect.yieldNow;
        assert.isTrue(Option.isSome(yield* manager.get(providerSessionId)));
        assert.equal((yield* Ref.get(state)).closeCount, 0);
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 1000,
            startTurn: Ref.get(holdStart).pipe(
              Effect.flatMap((hold) =>
                hold
                  ? Deferred.succeed(startHeld, undefined).pipe(Effect.andThen(Effect.never))
                  : Effect.void,
              ),
            ),
          }),
        ),
      );
    }),
);

it.effect("ProviderSessionManagerV2 stops a session still opening when its layer shuts down", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const handshakeStarted = yield* Deferred.make<void>();
    yield* Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread-provider-session-manager-shutdown-during-open");
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });
      yield* eventSink.write({
        events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
      });
      // Detached, like an open the layer does not own: only the session
      // scope's parent can stop its process when the layer closes.
      yield* manager
        .open({ threadId, providerSessionId, modelSelection, runtimePolicy })
        .pipe(Effect.forkDetach);
      yield* Deferred.await(handshakeStarted);
      assert.equal((yield* Ref.get(state)).closeCount, 0);
    }).pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 60_000,
          beforeOpen: () =>
            Deferred.succeed(handshakeStarted, undefined).pipe(Effect.andThen(Effect.never)),
          spawnBeforeOpen: true,
        }),
      ),
    );

    assert.equal((yield* Ref.get(state)).closeCount, 1);
  }),
);

it.effect("ProviderSessionManagerV2 releases live sessions when its layer shuts down", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const effect = Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread-provider-session-manager-shutdown");
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });

      yield* eventSink.write({
        events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
      });
      yield* manager.open({
        threadId,
        providerSessionId,
        modelSelection,
        runtimePolicy,
      });

      const liveState = yield* Ref.get(state);
      assert.equal(liveState.openCount, 1);
      assert.equal(liveState.closeCount, 0);
    });

    yield* effect.pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 60_000,
        }),
      ),
    );

    assert.equal((yield* Ref.get(state)).closeCount, 1);
  }),
);

it.effect("ProviderSessionManagerV2 releases sessions in parallel on server shutdown", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    yield* Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const now = yield* DateTime.now;
      for (const name of ["a", "b", "c"]) {
        const threadId = ThreadId.make(`thread-provider-session-manager-parallel-shutdown-${name}`);
        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });
        yield* manager.open({
          threadId,
          providerSessionId: yield* idAllocator.allocate.providerSession({
            providerInstanceId: modelSelection.instanceId,
            threadId,
          }),
          modelSelection,
          runtimePolicy,
        });
      }

      // Every close hangs until its time box ends. One time box must cover all
      // three sessions, or a busy server outlives the launcher's kill timer.
      const stopping = yield* manager.shutdown.pipe(Effect.forkChild);
      yield* TestClock.adjust("30 seconds");
      yield* Effect.yieldNow;
      assert.isDefined(stopping.pollUnsafe());
    }).pipe(
      Effect.provide(layerTest({ state, idleTimeoutMs: 60_000, hangSessionScopeClose: true })),
    );
  }),
);

it.effect("ProviderSessionManagerV2 interrupts event subscriptions on server shutdown", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const effect = Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread-provider-session-manager-shutdown-subscription");
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });
      yield* eventSink.write({
        events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
      });
      const runtime = yield* manager.open({
        threadId,
        providerSessionId,
        modelSelection,
        runtimePolicy,
      });
      const bufferedSubscription = yield* runtime.subscribeEvents!;
      const activeSubscription = yield* runtime.subscribeEvents!;
      const adapterQueue = (yield* Ref.get(state)).eventQueues.get(String(providerSessionId));
      assert.isDefined(adapterQueue);
      yield* Queue.offer(adapterQueue!, {
        type: "provider_session.updated",
        driver: CODEX_DRIVER,
        providerSession: runtime.providerSession,
      });
      assert.isTrue(Option.isSome(yield* activeSubscription.events.pipe(Stream.runHead)));

      yield* manager.shutdown;

      // Buffered events are dropped and the consumer sees an interruption, not
      // a clean end, so it leaves run settlement to restart recovery.
      const exit = yield* bufferedSubscription.events.pipe(Stream.runCollect, Effect.exit);
      assert.isTrue(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause));
    });

    yield* effect.pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 60_000 })));
  }),
);

it.effect("ProviderSessionManagerV2 drains subscribers when the provider stops", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const closed = yield* Deferred.make<void>();
    const effect = Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread-provider-session-manager-provider-stop");
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });
      yield* eventSink.write({
        events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
      });
      const runtime = yield* manager.open({
        threadId,
        providerSessionId,
        modelSelection,
        runtimePolicy,
      });
      const subscription = yield* runtime.subscribeEvents!;
      const filtered = yield* runtime.subscribeFilteredEvents!(
        (event) => event.type === "turn.terminal",
      );
      const terminals = yield* filtered.events.pipe(Stream.runCollect, Effect.forkScoped);
      const collected = yield* subscription.events.pipe(Stream.runCollect, Effect.forkScoped);
      const adapterQueue = (yield* Ref.get(state)).eventQueues.get(String(providerSessionId));
      assert.isDefined(adapterQueue);
      const providerThreadId = idAllocator.derive.providerThread({
        driver: CODEX_DRIVER,
        nativeThreadId: "provider-stop-thread",
      });
      const providerTurnId = idAllocator.derive.providerTurn({
        driver: CODEX_DRIVER,
        nativeTurnId: "provider-stop-turn",
      });
      yield* Queue.offer(adapterQueue!, {
        type: "turn.terminal",
        driver: CODEX_DRIVER,
        providerThreadId,
        providerTurnId,
        runOrdinal: 1,
        status: "completed",
        failure: null,
        threadDisposition: "reusable",
      });
      yield* Queue.offer(adapterQueue!, {
        type: "provider_session.updated",
        driver: CODEX_DRIVER,
        providerSession: {
          ...runtime.providerSession,
          status: "stopped",
          updatedAt: now,
        },
      });
      yield* Queue.end(adapterQueue!);

      assert.deepEqual(
        (yield* Fiber.join(terminals)).map((event) => event.type),
        ["turn.terminal"],
      );
      const events = Array.from(yield* Fiber.join(collected));
      assert.deepEqual(
        events.map((event) => event.type),
        ["turn.terminal", "provider_session.updated"],
      );
      yield* Deferred.await(closed);
      assert.isTrue(Option.isNone(yield* manager.get(providerSessionId)));
      assert.equal((yield* Ref.get(state)).closeCount, 1);
    });

    yield* effect.pipe(Effect.provide(layerTest({ state, closed, idleTimeoutMs: 60_000 })));
  }),
);

it.effect("persists late context usage without a run subscriber", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    yield* Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:late-context-usage");
      const providerSessionId = idAllocator.derive.providerSession({
        providerInstanceId: modelSelection.instanceId,
      });
      yield* eventSink.write({
        events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
      });
      const runtime = yield* manager.open({
        threadId,
        providerSessionId,
        modelSelection,
        runtimePolicy,
      });
      const queue = (yield* Ref.get(state)).eventQueues.get(String(providerSessionId))!;
      const providerThread = makeProviderThread({ idAllocator, threadId, providerSessionId, now });
      const subscription = yield* runtime.subscribeEvents!;
      yield* Queue.offer(queue, {
        type: "provider_thread.updated",
        driver: CODEX_DRIVER,
        sessionScoped: true,
        providerThread: {
          ...providerThread,
          contextUsage: { usedTokens: 13101, maxTokens: 1048576 },
        },
      });
      // The pump publishes this marker after persisting the session-scoped update.
      yield* Queue.offer(queue, {
        type: "provider_thread.updated",
        driver: CODEX_DRIVER,
        providerThread,
      });
      yield* subscription.events.pipe(
        Stream.filter((event) => event.type === "provider_thread.updated"),
        Stream.runHead,
      );
      const records = yield* projections.getThreadRecords(threadId, ["providerThreads"]);
      assert.deepInclude(records.providerThreads[0]?.contextUsage, { usedTokens: 13101 });
    }).pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 60_000 })));
  }),
);

it.effect("persists post-settle command updates without a run subscriber", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    yield* Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:post-settle-command");
      const providerSessionId = idAllocator.derive.providerSession({
        providerInstanceId: modelSelection.instanceId,
      });
      yield* eventSink.write({
        events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
      });
      const runtime = yield* manager.open({
        threadId,
        providerSessionId,
        modelSelection,
        runtimePolicy,
      });
      const queue = (yield* Ref.get(state)).eventQueues.get(String(providerSessionId))!;
      const runId = idAllocator.derive.run({ threadId, ordinal: 1 });
      const providerThread = makeProviderThread({ idAllocator, threadId, providerSessionId, now });
      const providerTurnId = idAllocator.derive.providerTurn({
        driver: CODEX_DRIVER,
        nativeTurnId: "post-settle-turn",
      });
      const nativeId = "post-settle-command";
      const command = {
        id: idAllocator.derive.turnItemFromProviderItem({
          driver: CODEX_DRIVER,
          nativeItemId: nativeId,
        }),
        threadId,
        runId,
        nodeId: null,
        providerThreadId: providerThread.id,
        providerTurnId,
        nativeItemRef: { driver: CODEX_DRIVER, nativeId, strength: "strong" },
        parentItemId: null,
        ordinal: 1,
        type: "command_execution",
        title: "Run benchmark",
        input: "bench",
        startedAt: now,
        updatedAt: now,
      } as const;
      for (const status of ["running", "completed"] as const) {
        const subscription = yield* runtime.subscribeEvents!;
        yield* Queue.offer(queue, {
          type: "turn_item.updated",
          driver: CODEX_DRIVER,
          sessionScoped: true,
          turnItem: {
            ...command,
            status,
            completedAt: status === "completed" ? now : null,
            ...(status === "running" ? { wakesAgent: true } : {}),
          },
        });
        // The pump publishes this marker after committing the command update.
        yield* Queue.offer(queue, {
          type: "provider_thread.updated",
          driver: CODEX_DRIVER,
          providerThread,
        });
        const marker = yield* subscription.events.pipe(
          Stream.filter(
            (event) =>
              event.type === "provider_thread.updated" || event.type === "turn_item.updated",
          ),
          Stream.runHead,
        );
        assert.isTrue(Option.isSome(marker) && marker.value.type === "provider_thread.updated");
        const { turnItems } = yield* projections.getThreadRecords(threadId, ["turnItems"]);
        assert.lengthOf(turnItems, 1);
        assert.include(turnItems[0], { id: command.id, runId, status });
        if (status === "running") assert.include(turnItems[0], { wakesAgent: true });
      }
    }).pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 60_000 })));
  }),
);

it.effect("ProviderSessionManagerV2 fails a turn whose provider retry never resumes", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const interrupted = yield* Deferred.make<void>();
    const effect = Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread-provider-session-manager-retry-stall");
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });
      const providerThread = makeProviderThread({ idAllocator, threadId, providerSessionId, now });
      yield* eventSink.write({
        events: [
          yield* makeThreadCreatedEvent({ idAllocator, threadId, now }),
          {
            id: yield* idAllocator.allocate.event({ threadId }),
            type: "provider-thread.updated",
            threadId,
            occurredAt: now,
            payload: providerThread,
          },
        ],
      });
      const runtime = yield* manager.open({
        threadId,
        providerSessionId,
        modelSelection,
        runtimePolicy,
      });
      const subscription = yield* runtime.subscribeEvents!;
      const published = yield* Queue.unbounded<void>();
      // The pump updates the stall watch before it publishes a turn item.
      const collected = yield* subscription.events.pipe(
        Stream.tap((event) =>
          event.type === "turn_item.updated" ? Queue.offer(published, undefined) : Effect.void,
        ),
        Stream.runCollect,
        Effect.forkScoped,
      );
      const adapterQueue = (yield* Ref.get(state)).eventQueues.get(String(providerSessionId));
      assert.isDefined(adapterQueue);
      const providerTurnId = idAllocator.derive.providerTurn({
        driver: CODEX_DRIVER,
        nativeTurnId: "retry-stall-turn",
      });
      const failure = makeProviderFailure({
        message: "Rate limit exceeded",
        code: "rate_limited",
        class: "usage_limit",
        retryable: true,
      });
      const retry = { attempt: 2, maxAttempts: 5, retryDelayMs: 60_000 };
      const retryItem = (status: "running" | "interrupted") =>
        makeProviderRetryTurnItem({
          driver: CODEX_DRIVER,
          threadId,
          runId: null,
          nodeId: null,
          providerThreadId: providerThread.id,
          providerTurnId,
          itemOrdinal: 3,
          failure,
          retry,
          status,
          startedAt: now,
          updatedAt: now,
        });
      yield* Queue.offer(adapterQueue!, {
        type: "turn_item.updated",
        driver: CODEX_DRIVER,
        turnItem: retryItem("running"),
      });
      yield* Queue.take(published);
      const offerOutput = (outputThreadId: ThreadId) =>
        Queue.offer(adapterQueue!, {
          type: "turn_item.updated",
          driver: CODEX_DRIVER,
          turnItem: {
            id: idAllocator.derive.turnItemFromProviderItem({
              driver: CODEX_DRIVER,
              nativeItemId: `retry-stall-output-${outputThreadId}`,
            }),
            threadId: outputThreadId,
            runId: null,
            nodeId: null,
            providerThreadId: providerThread.id,
            providerTurnId,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 4,
            type: "compaction",
            driver: CODEX_DRIVER,
            status: "running",
            title: "Compacting context",
            startedAt: now,
            completedAt: null,
            updatedAt: now,
          },
        }).pipe(Effect.andThen(Queue.take(published)));
      // The stall window is 15 minutes plus the provider's announced retry delay.
      yield* TestClock.adjust("15 minutes");
      assert.equal((yield* Ref.get(state)).interruptCount, 0);
      // Output on the retry's thread proves the provider is alive, so a new window starts.
      yield* offerOutput(threadId);
      yield* TestClock.adjust("1 minute");
      // Another thread's output lets the timer start its next wait and does not count.
      yield* offerOutput(ThreadId.make("thread-provider-session-manager-retry-stall-other"));
      yield* TestClock.adjust("15 minutes");
      assert.equal((yield* Ref.get(state)).interruptCount, 0);
      yield* TestClock.adjust("1 minute");
      yield* Deferred.await(interrupted);
      yield* Queue.offer(adapterQueue!, {
        type: "turn_item.updated",
        driver: CODEX_DRIVER,
        turnItem: retryItem("interrupted"),
      });
      yield* Queue.offer(adapterQueue!, {
        type: "provider_turn.updated",
        driver: CODEX_DRIVER,
        threadId,
        providerTurn: {
          id: providerTurnId,
          providerThreadId: providerThread.id,
          nodeId: idAllocator.derive.rootNode({
            runId: idAllocator.derive.run({ threadId, ordinal: 1 }),
          }),
          runAttemptId: null,
          nativeTurnRef: null,
          ordinal: 1,
          status: "interrupted",
          startedAt: now,
          completedAt: now,
        },
      });
      yield* Queue.offer(adapterQueue!, {
        type: "turn.terminal",
        driver: CODEX_DRIVER,
        providerThreadId: providerThread.id,
        providerTurnId,
        runOrdinal: 1,
        status: "interrupted",
        failure: null,
        threadDisposition: "reusable",
      });
      yield* Queue.offer(adapterQueue!, {
        type: "provider_session.updated",
        driver: CODEX_DRIVER,
        providerSession: { ...runtime.providerSession, status: "stopped", updatedAt: now },
      });
      yield* Queue.end(adapterQueue!);

      const events = Array.from(yield* Fiber.join(collected));
      const terminal = events.find((event) => event.type === "turn.terminal");
      const providerTurn = events.find((event) => event.type === "provider_turn.updated");
      assert.equal(
        providerTurn?.type === "provider_turn.updated" ? providerTurn.providerTurn.status : null,
        "failed",
      );
      assert.deepEqual(terminal, {
        type: "turn.terminal",
        driver: CODEX_DRIVER,
        providerThreadId: providerThread.id,
        providerTurnId,
        runOrdinal: 1,
        failureItemOrdinal: 3,
        status: "failed",
        failure: { ...failure, retryable: false },
        retry,
        retryStartedAt: now,
        threadDisposition: "reusable",
      });
    });

    yield* effect.pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 60 * 60_000,
          interruptTurn: Deferred.succeed(interrupted, undefined).pipe(Effect.asVoid),
        }),
      ),
    );
  }),
);

it.effect(
  "ProviderSessionManagerV2 issues MCP credentials before opening and revokes them on close",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const mcpConfigs = yield* Ref.make<
        ReadonlyArray<McpProviderSession.McpProviderSessionConfig | undefined>
      >([]);
      const effect = Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const registry = yield* McpSessionRegistry.McpSessionRegistry;
        const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread-provider-session-manager-mcp");
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });

        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });
        yield* manager.open({
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });

        const captured = (yield* Ref.get(mcpConfigs))[0];
        assert.isDefined(captured);
        assert.equal(captured?.threadId, threadId);
        assert.equal(captured?.providerInstanceId, modelSelection.instanceId);
        assert.equal(captured?.endpoint, "http://127.0.0.1:43123/mcp");
        const token = captured?.authorizationHeader.replace(/^Bearer\s+/, "");
        assert.isDefined(token);
        const resolved = yield* registry.resolve(token!);
        assert.equal(resolved?.thread.threadId, threadId);
        assert.deepEqual(
          resolved?.capabilities,
          new Set(["preview", "orchestration", "worktree", "pull-requests"]),
        );

        yield* manager.close(providerSessionId);
        assert.isUndefined(yield* mcpSessions.read(threadId));
        assert.isUndefined(yield* registry.resolve(token!));
      });

      yield* effect.pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 1_000,
            mcpConfigs,
          }),
        ),
      );
    }),
);

it.effect(
  "ProviderSessionManagerV2 withholds the preview capability when agent browser access is off",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const mcpConfigs = yield* Ref.make<
        ReadonlyArray<McpProviderSession.McpProviderSessionConfig | undefined>
      >([]);
      const effect = Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const registry = yield* McpSessionRegistry.McpSessionRegistry;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread-provider-session-manager-no-browser");
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });

        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });
        yield* manager.open({
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });

        const captured = (yield* Ref.get(mcpConfigs))[0];
        assert.isDefined(captured);
        assert.equal(captured?.browserToolsAvailable, false);
        const token = captured?.authorizationHeader.replace(/^Bearer\s+/, "");
        const resolved = yield* registry.resolve(token!);
        assert.deepEqual(
          resolved?.capabilities,
          new Set(["orchestration", "worktree", "pull-requests"]),
        );

        yield* manager.close(providerSessionId);
      });

      yield* effect.pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 1_000,
            mcpConfigs,
            // orDie: the test layer's settings-normalization error cannot
            // occur for a literal override and the slot requires error never.
            serverSettingsLayer: ServerSettings.layerTest({
              enableAgentBrowserAccess: false,
            }).pipe(Layer.orDie),
          }),
        ),
      );
    }),
);

it.effect("ProviderSessionManagerV2 honors a project browser-access opt-out", () =>
  Effect.gen(function* () {
    const captured = yield* runBrowserAccessScenario({
      enableAgentBrowserAccess: true,
      projectOverride: false,
    });
    assert.isDefined(captured);
    assert.equal(captured?.browserToolsAvailable, false);
  }),
);

it.effect("ProviderSessionManagerV2 honors a project browser-access opt-in", () =>
  Effect.gen(function* () {
    const captured = yield* runBrowserAccessScenario({
      enableAgentBrowserAccess: false,
      projectOverride: true,
    });
    assert.isDefined(captured);
    assert.isTrue(captured?.capabilities?.has("preview"));
    assert.equal(captured?.browserToolsAvailable, true);
  }),
);

it.effect("ProviderSessionManagerV2 fails browser access closed for a missing project", () =>
  Effect.gen(function* () {
    const captured = yield* runBrowserAccessScenario({
      enableAgentBrowserAccess: true,
      projectOverride: true,
      projectExists: false,
    });
    assert.isDefined(captured);
    assert.equal(captured?.browserToolsAvailable, false);
  }),
);

it.effect("ProviderSessionManagerV2 fails browser access closed for a missing thread", () =>
  Effect.gen(function* () {
    const captured = yield* runBrowserAccessScenario({
      enableAgentBrowserAccess: true,
      projectOverride: true,
      createThread: false,
    });
    assert.isDefined(captured);
    assert.equal(captured?.browserToolsAvailable, false);
  }),
);

it.effect.each([
  // Codex leaves out the library's own folder instead, so another skill of that name stays.
  { driver: "codex", off: ["grill-me"] },
  { driver: "opencode", off: ["grill-me", "review"] },
])("ProviderSessionManagerV2 gives $driver the skills that are off", ({ driver, off }) =>
  Effect.gen(function* () {
    for (const settingsUnreadable of [false, true]) {
      const captured = yield* runBrowserAccessScenario({
        enableAgentBrowserAccess: true,
        projectOverride: true,
        toolOverrides: { skills: { "grill-me": false } },
        driver: ProviderDriverKind.make(driver),
        sharedSkillsOff: ["review"],
        settingsUnreadable,
      });
      assert.deepEqual(captured?.tools?.disabledSkills, off);
    }
  }),
);

it.effect("ProviderSessionManagerV2 keeps a thread's skills off when settings can't be read", () =>
  Effect.gen(function* () {
    const captured = yield* runBrowserAccessScenario({
      enableAgentBrowserAccess: true,
      projectOverride: true,
      toolOverrides: { skills: { "grill-me": false, review: true } },
      settingsUnreadable: true,
    });
    assert.equal(captured?.browserToolsAvailable, false);
    assert.deepEqual(captured?.tools?.servers, []);
    assert.deepEqual(captured?.tools?.disabledSkills, ["grill-me"]);
  }),
);

it.effect(
  "ProviderSessionManagerV2 keeps a project's tool settings when the project can't be found",
  () =>
    Effect.gen(function* () {
      const captured = yield* runBrowserAccessScenario({
        enableAgentBrowserAccess: true,
        projectOverride: true,
        projectExists: false,
        mcpServers: {
          docs: {
            enabled: true,
            transport: { type: "stdio", command: "docs-mcp", args: [], env: [] },
          },
        },
        projectMcpServers: { docs: { enabled: false } },
      });
      assert.deepEqual(captured?.tools?.servers, []);
    }),
);

it.effect(
  "ProviderSessionManagerV2 fills MCP servers' environment variables and leaves out one that isn't set",
  () =>
    Effect.gen(function* () {
      const captured = yield* runBrowserAccessScenario({
        enableAgentBrowserAccess: true,
        projectOverride: true,
        mcpServers: {
          linear: {
            enabled: true,
            transport: {
              type: "http",
              url: "https://mcp.linear.app/mcp",
              headers: [
                { name: "Authorization", value: "Bearer ${LINEAR_TOKEN}", sensitive: false },
              ],
            },
          },
          privatekey: {
            enabled: true,
            transport: {
              type: "http",
              url: "https://no-binding.invalid",
              headers: [{ name: "X-Key", value: "{{FIXTURE_KEY}}", sensitive: false }],
            },
          },
          tracker: {
            enabled: true,
            transport: {
              type: "stdio",
              command: "tracker-mcp",
              args: [],
              env: [{ name: "TOKEN", value: "${env:TRACKER_TOKEN}", sensitive: false }],
            },
          },
        },
      }).pipe(
        Effect.provide(
          Layer.mock(ApiKeyStore.ApiKeyStore)({
            gate: undefined,
            list: () => Effect.succeed([]),
            shared: (name) =>
              Effect.succeed(
                name === "FIXTURE_KEY" ? Redacted.make("test-saved-value") : undefined,
              ),
          }),
        ),
        Effect.provideService(HostProcess.Environment, { LINEAR_TOKEN: "lin-123" }),
        // No login shell to read on Windows, so only the environment counts.
        Effect.provideService(HostProcess.Platform, "win32"),
      );
      assert.deepEqual(captured?.tools?.servers, [
        {
          name: "linear",
          transport: {
            type: "http",
            url: "https://mcp.linear.app/mcp",
            headers: [{ name: "Authorization", value: "Bearer lin-123", sensitive: false }],
          },
        },
      ]);
      assert.deepEqual(captured?.tools?.leftOut, [
        { name: "tracker", reason: "TRACKER_TOKEN is not set on this computer" },
        { name: "privatekey", reason: "there is no key FIXTURE_KEY for all chats" },
      ]);
    }),
);

// Grok and Muse get the mode when their program starts, so a warm one would keep the old mode.
it.effect.each([true, false])(
  "restarts a program that was started in another permission mode (mode set at start: %s)",
  (atStart) =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const busy = yield* Ref.make(false);
      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const threadId = ThreadId.make("thread-mode-at-start");
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          threadId,
          providerInstanceId: modelSelection.instanceId,
        });
        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({ idAllocator, threadId, now: yield* DateTime.now }),
          ],
        });
        const open = (runtimeMode: "full-access" | "approval-required") =>
          manager.open({
            threadId,
            providerSessionId,
            modelSelection,
            runtimePolicy: { ...runtimePolicy, runtimeMode },
          });
        const first = yield* open("approval-required");
        assert.strictEqual(yield* open("approval-required"), first);
        // A looser mode does not cut off background work.
        yield* Ref.set(busy, true);
        assert.strictEqual(yield* open("full-access"), first);
        yield* Ref.set(busy, false);
        const second = yield* open("full-access");
        assert.equal(second === first, !atStart);
        assert.strictEqual(yield* open("full-access"), second);
        // A stricter one does: the turn must not run in the looser mode.
        yield* Ref.set(busy, true);
        const third = yield* open("approval-required");
        assert.equal(third === second, !atStart);
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            hasPendingBackgroundWork: Ref.get(busy),
            capabilities: {
              ...ExclusiveCapabilities,
              sessions: {
                ...ExclusiveCapabilities.sessions,
                supportsRuntimeModeSwitchInSession: !atStart,
              },
            },
          }),
        ),
      );
    }),
);

it.effect.each([true, false])(
  "refreshes warm tools after settings edits and key rotation (exclusive=%s)",
  (exclusive) =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const mcpConfigs = yield* Ref.make<
        ReadonlyArray<McpProviderSession.McpProviderSessionConfig | undefined>
      >([]);
      const settings = yield* ServerSettings.ServerSettingsService.pipe(
        Effect.provide(ServerSettings.layerTest()),
      );
      const nativeBusy = yield* Ref.make(false);
      const key = yield* Ref.make("fixture-id-a");
      const gate = makeToolGate();
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          gate.close();
        }),
      );
      const server = {
        enabled: true,
        transport: {
          type: "http" as const,
          url: "https://fixture.invalid/mcp",
          headers: [{ name: "Authorization", value: "{{FIXTURE}}", sensitive: false }],
        },
      };
      yield* settings.updateSettings({ mcpServers: { docs: server } });
      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const threadId = ThreadId.make("thread-tools-settings");
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          threadId,
          providerInstanceId: modelSelection.instanceId,
        });
        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({ idAllocator, threadId, now: yield* DateTime.now }),
          ],
        });
        const open = manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });
        const sessions = yield* McpProviderSessions.McpProviderSessions;
        const currentTools = sessions.read(threadId).pipe(Effect.map((session) => session?.tools));
        const first = yield* open;
        const initial = yield* currentTools;
        assert.equal(initial?.servers.length, 1);
        assert.strictEqual(yield* open, first);
        const peer = ThreadId.make("other-tools-chat");
        if (!exclusive) {
          yield* eventSink.write({
            events: [
              yield* makeThreadCreatedEvent({
                idAllocator,
                threadId: peer,
                now: yield* DateTime.now,
              }),
            ],
          });
          yield* manager.open({ threadId: peer, providerSessionId, modelSelection, runtimePolicy });
        }
        yield* Ref.set(key, "fixture-id-b");
        yield* Effect.addFinalizer(() => Effect.sync(() => publishAppMonitors([])));
        publishAppMonitors([{ threadId, monitorId: "fixture-monitor", description: "fixture" }]);
        assert.strictEqual(yield* open, first);
        assert.equal((yield* currentTools)?.fingerprint, initial?.fingerprint);
        publishAppMonitors([]);
        const now = yield* DateTime.now;
        const providerThread = makeProviderThread({
          idAllocator,
          threadId,
          providerSessionId,
          now,
        });
        const tasks = (pending: boolean) =>
          eventSink.write({
            events: [
              {
                id: EventId.make(pending ? "fixture-task-start" : "fixture-task-finish"),
                type: "provider-thread.updated",
                threadId,
                occurredAt: now,
                payload: {
                  ...providerThread,
                  pendingBackgroundTasks: pending
                    ? [{ taskId: "fixture-bg", kind: "command" as const }]
                    : [],
                },
              },
            ],
          });
        yield* tasks(true);
        assert.strictEqual(yield* open, first);
        assert.equal((yield* currentTools)?.fingerprint, initial?.fingerprint);
        yield* tasks(false);
        yield* Ref.set(nativeBusy, true);
        assert.strictEqual(yield* open, first);
        assert.equal((yield* currentTools)?.fingerprint, initial?.fingerprint);
        yield* Ref.set(nativeBusy, false);
        const rotated = yield* open;
        const rotatedTools = yield* currentTools;
        assert.notEqual(rotatedTools?.fingerprint, initial?.fingerprint);
        assert.equal(first === rotated, !exclusive);
        assert.strictEqual(yield* open, rotated);
        if (!exclusive)
          assert.equal((yield* sessions.read(peer))?.tools?.fingerprint, initial?.fingerprint);
        yield* settings.updateSettings({
          mcpServers: {
            docs: {
              ...server,
              transport: { ...server.transport, url: "https://fixture.invalid/changed" },
            },
          },
        });
        const edited = yield* open;
        assert.equal((yield* currentTools)?.servers.length, 0);
        assert.equal(edited === rotated, !exclusive);
        assert.notEqual((yield* currentTools)?.fingerprint, rotatedTools?.fingerprint);
        yield* settings.updateSettings({ mcpServers: { docs: { ...server, enabled: false } } });
        const disabled = yield* open;
        assert.strictEqual(disabled, edited);
        assert.equal((yield* currentTools)?.servers.length, 0);
        yield* settings.updateSettings({ mcpServers: { docs: server } });
        yield* open;
        yield* settings.updateSettings({ mcpServers: { docs: null } });
        yield* open;
        assert.equal((yield* currentTools)?.servers.length, 0);
        const configs = yield* Ref.get(mcpConfigs);
        assert.deepEqual(
          configs.map((config) => config?.tools?.servers.length),
          exclusive ? [1, 1, 0, 1, 0] : [1],
        );
        assert.isTrue(configs.every((config) => config?.endpoint.endsWith("/mcp")));

        // A key taken away reloads the chat's tools once, not at every message after it.
        const unloads = Ref.get(state).pipe(
          Effect.map((current) => current.unloadedNativeThreadIds.length),
        );
        const isPrivate = () => true;
        yield* Effect.promise(() =>
          gate.mcp(
            threadId,
            async () => {},
            () => false,
            isPrivate,
          ),
        );
        const unloadsBefore = yield* unloads;
        gate.changed([]);
        const reloaded = yield* open;
        assert.equal(yield* unloads, unloadsBefore + (exclusive ? 0 : 1));
        assert.strictEqual(yield* open, reloaded);
        assert.equal(yield* unloads, unloadsBefore + (exclusive ? 0 : 1));
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            mcpConfigs,
            hasPendingBackgroundWork: Ref.get(nativeBusy),
            hasPendingBackgroundWorkForThread: Ref.get(nativeBusy),
            capabilities: exclusive ? ExclusiveCapabilities : CodexCapabilities,
            serverSettingsLayer: Layer.succeed(ServerSettings.ServerSettingsService, settings),
          }).pipe(
            Layer.provide(
              Layer.mock(ApiKeyStore.ApiKeyStore)({
                gate,
                peer: { machine: "Mac" } as Peer,
                resolveTool: () => Effect.succeed(Redacted.make("unused-private-fixture")),
                list: () =>
                  Ref.get(key).pipe(
                    Effect.map((id) => [
                      {
                        id,
                        name: "FIXTURE",
                        scope: "all" as const,
                        label: "Demo",
                        threadId: null,
                        createdAt: 1,
                        expiresAt: null,
                        connections: [
                          {
                            device: "Mac" as const,
                            kind: "mcp" as const,
                            delivery: "env" as const,
                            tool: "docs",
                            variable: "AUTHORIZATION",
                            target: "https://fixture.invalid/mcp",
                          },
                        ],
                      },
                    ]),
                  ),
              }),
            ),
          ),
        ),
      );
    }),
);

it.effect("ProviderSessionManagerV2 revokes MCP credentials when release persistence fails", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const mcpConfigs = yield* Ref.make<
      ReadonlyArray<McpProviderSession.McpProviderSessionConfig | undefined>
    >([]);
    const effect = Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const registry = yield* McpSessionRegistry.McpSessionRegistry;
      const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread-provider-session-manager-mcp-release-failure");
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });

      yield* eventSink.write({
        events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
      });
      yield* manager.open({
        threadId,
        providerSessionId,
        modelSelection,
        runtimePolicy,
      });

      const captured = (yield* Ref.get(mcpConfigs))[0];
      const token = captured?.authorizationHeader.replace(/^Bearer\s+/, "");
      assert.isDefined(token);
      assert.isDefined(yield* registry.resolve(token!));

      const closeError = yield* manager.close(providerSessionId).pipe(Effect.flip);
      assert.equal(closeError._tag, "ProviderSessionCloseError");
      assert.isUndefined(yield* mcpSessions.read(threadId));
      assert.isUndefined(yield* registry.resolve(token!));
    });

    yield* effect.pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 1_000,
          mcpConfigs,
          failReleaseEventWrites: true,
        }),
      ),
    );
  }),
);

it.effect(
  "ProviderSessionManagerV2 keeps a thread attached when an earlier attach of it is interrupted",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const armed = yield* Ref.make(false);
      const paused = yield* Deferred.make<void>();
      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const registry = yield* McpSessionRegistry.McpSessionRegistry;
        const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
        const now = yield* DateTime.now;
        const owner = ThreadId.make("thread-provider-session-manager-attach-race-owner");
        const threadId = ThreadId.make("thread-provider-session-manager-attach-race");
        const providerSessionId = idAllocator.derive.providerSession({
          providerInstanceId: modelSelection.instanceId,
        });
        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({ idAllocator, threadId: owner, now }),
            yield* makeThreadCreatedEvent({ idAllocator, threadId, now }),
          ],
        });
        const runtime = yield* manager.open({
          threadId: owner,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        const resume = runtime.resumeThread({
          threadId,
          providerThread: makeProviderThread({
            idAllocator,
            threadId,
            providerSessionId,
            now,
            nativeThreadId: "native-attach-race",
          }),
        });

        // The first attach of the thread is stopped after attaching it, while
        // a second attach of the same thread is already on its way.
        yield* Ref.set(armed, true);
        const first = yield* resume.pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.await(paused);
        const second = yield* resume.pipe(Effect.forkChild({ startImmediately: true }));
        yield* Fiber.interrupt(first);
        yield* Fiber.join(second);

        // The second attach owns the thread's attachment and credential.
        const config = yield* mcpSessions.read(threadId);
        assert.isDefined(config);
        const token = config!.authorizationHeader.replace(/^Bearer\s+/, "");
        assert.equal((yield* registry.resolve(token))?.thread.threadId, threadId);
      }).pipe(
        Effect.provide(
          layerTest({ state, idleTimeoutMs: 60_000, pauseAttachWrite: { armed, paused } }),
        ),
      );
    }),
);

it.effect.each(["empty", "already loaded"] as const)(
  "a late resume cannot change what the replacement runtime has loaded (%s)",
  (replacementState) =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const started = yield* Deferred.make<void>();
      const finish = yield* Deferred.make<void>();
      const calls: Array<string | null> = [];
      const resumeThread: ProviderAdapter.ProviderAdapterV2SessionRuntime["resumeThread"] = ({
        providerThread,
      }) =>
        Effect.gen(function* () {
          calls.push(providerThread.nativeThreadRef!.nativeId);
          if (calls.length === 1) {
            yield* Deferred.succeed(started, undefined);
            yield* Deferred.await(finish);
          }
          return providerThread;
        });
      yield* Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread-late-resume");
        const providerSessionId = idAllocator.derive.providerSession({
          providerInstanceId: modelSelection.instanceId,
        });
        yield* sink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });
        const open = manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });
        const thread = (nativeThreadId: string) =>
          makeProviderThread({ idAllocator, threadId, providerSessionId, now, nativeThreadId });
        const old = yield* open;
        const pending = yield* old
          .resumeThread({ providerThread: thread("first") })
          .pipe(Effect.forkChild);
        yield* Deferred.await(started);
        yield* manager.close(providerSessionId);
        const replacement = yield* open;
        const nativeId = replacementState === "empty" ? "first" : "second";
        const resume = replacement.resumeThread({ providerThread: thread(nativeId) });
        if (replacementState === "already loaded") yield* resume;
        yield* Deferred.succeed(finish, undefined);
        yield* Fiber.join(pending);
        yield* resume;
        yield* resume;
        assert.deepEqual(calls, ["first", nativeId]);
        yield* manager.detach({ threadId, providerSessionId });
        assert.deepEqual((yield* Ref.get(state)).unloadedNativeThreadIds, [nativeId]);
      }).pipe(Effect.provide(layerTest({ state, runtime: { resumeThread } })));
    }),
);

it.effect(
  "ProviderSessionManagerV2 keeps a replacement session's attachment when a stale attach is interrupted",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const armed = yield* Ref.make(false);
      const paused = yield* Deferred.make<void>();
      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const registry = yield* McpSessionRegistry.McpSessionRegistry;
        const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
        const eventStore = yield* EventStore.EventStoreV2;
        const now = yield* DateTime.now;
        const owner = ThreadId.make("thread-provider-session-manager-stale-attach-owner");
        const threadId = ThreadId.make("thread-provider-session-manager-stale-attach");
        const providerSessionId = idAllocator.derive.providerSession({
          providerInstanceId: modelSelection.instanceId,
        });
        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({ idAllocator, threadId: owner, now }),
            yield* makeThreadCreatedEvent({ idAllocator, threadId, now }),
          ],
        });
        const runtime = yield* manager.open({
          threadId: owner,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });

        // An attach of the thread to this session stalls mid-write...
        yield* Ref.set(armed, true);
        const stale = yield* runtime
          .resumeThread({
            threadId,
            providerThread: makeProviderThread({
              idAllocator,
              threadId,
              providerSessionId,
              now,
              nativeThreadId: "native-stale-attach",
            }),
          })
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.await(paused);

        // ...while the session is replaced and the thread opens the new one.
        yield* manager.release({ providerSessionId, reason: "runtime_error" });
        const replacement = yield* manager.open({
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        const config = yield* mcpSessions.read(threadId);
        assert.isDefined(config);

        yield* Fiber.interrupt(stale);

        // The replacement keeps the thread and its credential.
        assert.equal(
          (yield* mcpSessions.read(threadId))?.providerSessionId,
          config!.providerSessionId,
        );
        const token = config!.authorizationHeader.replace(/^Bearer\s+/, "");
        assert.equal((yield* registry.resolve(token))?.thread.threadId, threadId);
        // Still attached: resuming on the replacement does not attach the thread again.
        const attachedEvents = eventStore
          .read({ threadId, eventType: "provider-session.attached" })
          .pipe(
            Stream.runCollect,
            Effect.map((events) => events.length),
          );
        const attachedBefore = yield* attachedEvents;
        yield* replacement.resumeThread({
          threadId,
          providerThread: makeProviderThread({
            idAllocator,
            threadId,
            providerSessionId,
            now,
            nativeThreadId: "native-stale-attach",
          }),
        });
        assert.equal(yield* attachedEvents, attachedBefore);
      }).pipe(
        Effect.provide(
          layerTest({ state, idleTimeoutMs: 60_000, pauseAttachWrite: { armed, paused } }),
        ),
      );
    }),
);

it.effect(
  "ProviderSessionManagerV2 revokes a reused credential after a resume stopped while checking it",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const armed = yield* Ref.make(false);
      const paused = yield* Deferred.make<void>();
      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const registry = yield* McpSessionRegistry.McpSessionRegistry;
        const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
        const now = yield* DateTime.now;
        const owner = ThreadId.make("thread-provider-session-manager-resolve-stop-owner");
        const threadId = ThreadId.make("thread-provider-session-manager-resolve-stop");
        const providerSessionId = idAllocator.derive.providerSession({
          providerInstanceId: modelSelection.instanceId,
        });
        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({ idAllocator, threadId: owner, now }),
            yield* makeThreadCreatedEvent({ idAllocator, threadId, now }),
          ],
        });
        const runtime = yield* manager.open({
          threadId: owner,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        const resume = runtime.resumeThread({
          threadId,
          providerThread: makeProviderThread({
            idAllocator,
            threadId,
            providerSessionId,
            now,
            nativeThreadId: "native-resolve-stop",
          }),
        });
        // The thread gets a credential, then detaches and keeps it for the work it left running.
        yield* resume;
        yield* manager.detach({ providerSessionId, threadId });
        const config = yield* mcpSessions.read(threadId);
        assert.isDefined(config);
        const token = config!.authorizationHeader.replace(/^Bearer\s+/, "");

        // A re-attach is stopped while it checks whether that credential is reusable.
        yield* Ref.set(armed, true);
        const stopped = yield* resume.pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.await(paused);
        yield* Fiber.interrupt(stopped);

        // Nothing holds the credential now, so a terminal release revokes it.
        yield* manager.release({ providerSessionId, reason: "manual_shutdown" });
        assert.isUndefined(yield* registry.resolve(token));
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 60_000,
            pauseResolve: { armed, paused },
            hasPendingBackgroundWorkForThread: Effect.succeed(true),
          }),
        ),
      );
    }),
);

it.effect("ProviderSessionManagerV2 duplicate detach preserves replacement MCP credentials", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const mcpConfigs = yield* Ref.make<
      ReadonlyArray<McpProviderSession.McpProviderSessionConfig | undefined>
    >([]);
    const effect = Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const registry = yield* McpSessionRegistry.McpSessionRegistry;
      const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread-provider-session-manager-replacement-mcp");
      const oldSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });
      const replacementSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });

      yield* eventSink.write({
        events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
      });
      yield* manager.open({
        threadId,
        providerSessionId: oldSessionId,
        modelSelection,
        runtimePolicy,
      });
      yield* manager.detach({ providerSessionId: oldSessionId, threadId });
      yield* manager.open({
        threadId,
        providerSessionId: replacementSessionId,
        modelSelection,
        runtimePolicy,
      });

      const replacement = (yield* Ref.get(mcpConfigs)).at(-1);
      assert.isDefined(replacement);
      const replacementToken = replacement?.authorizationHeader.replace(/^Bearer\s+/, "");
      assert.isDefined(replacementToken);
      assert.equal(
        (yield* mcpSessions.read(threadId))?.providerSessionId,
        replacement?.providerSessionId,
      );

      yield* manager.detach({ providerSessionId: oldSessionId, threadId });

      assert.equal(
        (yield* mcpSessions.read(threadId))?.providerSessionId,
        replacement?.providerSessionId,
      );
      assert.equal((yield* registry.resolve(replacementToken!))?.thread.threadId, threadId);
    });

    yield* effect.pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 1_000,
          capabilities: ExclusiveCapabilities,
          mcpConfigs,
        }),
      ),
    );
  }),
);

it.effect(
  "ProviderSessionManagerV2 detach of a superseded live session preserves replacement MCP credentials",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const mcpConfigs = yield* Ref.make<
        ReadonlyArray<McpProviderSession.McpProviderSessionConfig | undefined>
      >([]);
      const effect = Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const registry = yield* McpSessionRegistry.McpSessionRegistry;
        const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread-provider-session-manager-superseded-mcp");
        const oldSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });
        const replacementSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });

        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });
        yield* manager.open({
          threadId,
          providerSessionId: oldSessionId,
          modelSelection,
          runtimePolicy,
        });
        // The replacement opens while the old session is still attached: this is
        // the workspace-handoff sequence, where the queued continuation run can
        // start its session before the outbox executes the old session's detach.
        yield* manager.open({
          threadId,
          providerSessionId: replacementSessionId,
          modelSelection,
          runtimePolicy,
        });

        const replacement = (yield* Ref.get(mcpConfigs)).at(-1);
        assert.isDefined(replacement);
        const replacementToken = replacement?.authorizationHeader.replace(/^Bearer\s+/, "");
        assert.isDefined(replacementToken);
        assert.equal(
          (yield* mcpSessions.read(threadId))?.providerSessionId,
          replacement?.providerSessionId,
        );

        // First (non-duplicate) detach of the superseded session must not revoke
        // the replacement's credential or clear its config slot.
        yield* manager.detach({ providerSessionId: oldSessionId, threadId });

        assert.equal(
          (yield* mcpSessions.read(threadId))?.providerSessionId,
          replacement?.providerSessionId,
        );
        assert.equal((yield* registry.resolve(replacementToken!))?.thread.threadId, threadId);
      });

      yield* effect.pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 1_000,
            capabilities: ExclusiveCapabilities,
            mcpConfigs,
          }),
        ),
      );
    }),
);

it.effect(
  "ProviderSessionManagerV2 keeps a thread's MCP credential stable across detach and re-attach on a shared session",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const mcpConfigs = yield* Ref.make<
        ReadonlyArray<McpProviderSession.McpProviderSessionConfig | undefined>
      >([]);
      const effect = Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const registry = yield* McpSessionRegistry.McpSessionRegistry;
        const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread-provider-session-manager-stable-mcp");
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });

        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });
        yield* manager.open({
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });

        const original = (yield* Ref.get(mcpConfigs)).at(-1);
        assert.isDefined(original);
        const originalToken = original?.authorizationHeader.replace(/^Bearer\s+/, "");
        assert.isDefined(originalToken);

        // Workspace-change handoff on a shared multi-thread session (codex):
        // the thread detaches while the provider process keeps running, and the
        // process's MCP client keeps using the credential it was started with.
        yield* manager.detach({ providerSessionId, threadId, detail: "Workspace changed." });
        assert.equal(
          (yield* registry.resolve(originalToken!))?.thread.threadId,
          threadId,
          "detach must not revoke the credential the live provider process still holds",
        );

        // The continuation run re-attaches the same thread to the same session;
        // the credential must be reused, not rotated, so the provider process's
        // long-lived MCP client stays authorized.
        yield* manager.open({
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        assert.equal(
          (yield* mcpSessions.read(threadId))?.providerSessionId,
          original?.providerSessionId,
          "re-attach must reuse the existing credential, not rotate it",
        );
        assert.equal((yield* registry.resolve(originalToken!))?.thread.threadId, threadId);

        // Releasing the session (provider process gone) still revokes.
        yield* manager.close(providerSessionId);
        assert.isUndefined(yield* registry.resolve(originalToken!));
      });

      yield* effect.pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 1_000,
            mcpConfigs,
          }),
        ),
      );
    }),
);

it.effect(
  "ProviderSessionManagerV2 revokes a rotated credential despite a stale record on another live session",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const mcpConfigs = yield* Ref.make<
        ReadonlyArray<McpProviderSession.McpProviderSessionConfig | undefined>
      >([]);
      const effect = Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const registry = yield* McpSessionRegistry.McpSessionRegistry;
        const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread-provider-session-manager-stale-record");
        const s1 = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });
        const s2 = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });

        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });
        // S1 (shared session) records credential C1 for the thread, then the
        // thread detaches; S1 stays alive with the stale record.
        yield* manager.open({ threadId, providerSessionId: s1, modelSelection, runtimePolicy });
        yield* manager.detach({ providerSessionId: s1, threadId });

        // The credential dies externally, so S2's attach must rotate to C2.
        yield* registry.revokeThread(threadId);
        yield* manager.open({ threadId, providerSessionId: s2, modelSelection, runtimePolicy });
        const rotated = yield* mcpSessions.read(threadId);
        assert.isDefined(rotated);
        const rotatedToken = rotated?.authorizationHeader.replace(/^Bearer\s+/, "");
        assert.isDefined(yield* registry.resolve(rotatedToken!));

        // Releasing S2 must revoke C2 even though S1 still carries a stale
        // record (of dead C1) for the same thread.
        yield* manager.close(s2);
        assert.isUndefined(
          yield* registry.resolve(rotatedToken!),
          "stale record on S1 must not veto revoking S2's rotated credential",
        );
        yield* manager.close(s1);
      });

      yield* effect.pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 1_000, mcpConfigs })));
    }),
);

it.effect(
  "ProviderSessionManagerV2 protects a reused credential from a predecessor release during open",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const mcpConfigs = yield* Ref.make<
        ReadonlyArray<McpProviderSession.McpProviderSessionConfig | undefined>
      >([]);
      const duringOpen = yield* Ref.make<Effect.Effect<void>>(Effect.void);
      const effect = Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const registry = yield* McpSessionRegistry.McpSessionRegistry;
        const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread-provider-session-manager-open-race");
        const s1 = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });
        const s2 = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });

        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });
        yield* manager.open({ threadId, providerSessionId: s1, modelSelection, runtimePolicy });
        const original = (yield* Ref.get(mcpConfigs)).at(-1);
        const originalToken = original?.authorizationHeader.replace(/^Bearer\s+/, "");
        assert.isDefined(originalToken);
        yield* manager.detach({ providerSessionId: s1, threadId });

        // While S2's provider process is spawning (after prepare reused the
        // credential, before the entry is visible), the predecessor session
        // releases. Eager adapters (ACP, OpenCode) bake the credential into
        // the process during openSession, so the release must not revoke it;
        // rotating afterwards cannot repair those adapters.
        yield* Ref.set(duringOpen, manager.close(s1).pipe(Effect.orDie));
        yield* manager.open({ threadId, providerSessionId: s2, modelSelection, runtimePolicy });

        const slot = yield* mcpSessions.read(threadId);
        assert.equal(
          slot?.providerSessionId,
          original?.providerSessionId,
          "the credential the adapter was configured with must remain current",
        );
        assert.equal(
          (yield* registry.resolve(originalToken!))?.thread.threadId,
          threadId,
          "the predecessor release must not revoke a credential reserved by an in-flight open",
        );
        yield* manager.close(s2);
      });

      yield* effect.pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 1_000,
            mcpConfigs,
            beforeOpen: (input) =>
              input.providerSessionId === undefined
                ? Effect.void
                : Ref.get(duringOpen).pipe(
                    Effect.flatten,
                    Effect.tap(() => Ref.set(duringOpen, Effect.void)),
                  ),
          }),
        ),
      );
    }),
);

it.effect("ProviderSessionManagerV2 terminal detach revokes the thread's MCP credential", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const mcpConfigs = yield* Ref.make<
      ReadonlyArray<McpProviderSession.McpProviderSessionConfig | undefined>
    >([]);
    const effect = Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const registry = yield* McpSessionRegistry.McpSessionRegistry;
      const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread-provider-session-manager-terminal-detach");
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });

      yield* eventSink.write({
        events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
      });
      yield* manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });
      const issued = (yield* Ref.get(mcpConfigs)).at(-1);
      const token = issued?.authorizationHeader.replace(/^Bearer\s+/, "");
      assert.isDefined(yield* registry.resolve(token!));

      // Archive/delete detaches carry revokeMcpCredential: the token must die
      // with the thread even though the shared provider process lives on.
      yield* manager.detach({
        providerSessionId,
        threadId,
        detail: "Thread deleted.",
        revokeMcpCredential: true,
      });
      assert.isUndefined(yield* registry.resolve(token!));
      assert.isUndefined(yield* mcpSessions.read(threadId));
    });

    yield* effect.pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 1_000, mcpConfigs })));
  }),
);

it.effect("ProviderSessionManagerV2 releases idle sessions without sweeping all sessions", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const effect = Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const projectId = yield* idAllocator.allocate.project({
        fixtureName: "provider-session-manager-idle",
      });
      const threadId = yield* idAllocator.allocate.thread({
        fixtureName: "provider-session-manager-idle",
        projectId,
      });
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });

      yield* eventSink.write({
        events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
      });
      yield* manager.open({
        threadId,
        providerSessionId,
        modelSelection,
        runtimePolicy,
      });

      yield* TestClock.adjust("1 second");
      yield* Effect.yieldNow;

      const liveSession = yield* manager.get(providerSessionId);
      const runtimeState = yield* Ref.get(state);
      const projection = yield* projectionStore.getThreadProjection(threadId);

      assert.isTrue(Option.isNone(liveSession));
      assert.equal(runtimeState.openCount, 1);
      assert.equal(runtimeState.closeCount, 1);
      assert.equal(projection.providerSessions.at(-1)?.status, "stopped");
    });

    yield* effect.pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 1000 })));
  }),
);

it.effect("ProviderSessionManagerV2 persists release when session scope close hangs", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const effect = Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const threadId = yield* idAllocator.allocate.thread({
        fixtureName: "provider-session-manager-hung-close",
        projectId: yield* idAllocator.allocate.project({
          fixtureName: "provider-session-manager-hung-close",
        }),
      });
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });

      yield* eventSink.write({
        events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
      });
      yield* manager.open({
        threadId,
        providerSessionId,
        modelSelection,
        runtimePolicy,
      });

      yield* TestClock.adjust("1 second");
      yield* Effect.yieldNow;
      assert.isTrue(Option.isNone(yield* manager.get(providerSessionId)));

      yield* TestClock.adjust("30 seconds");
      yield* Effect.yieldNow;
      const projection = yield* projectionStore.getThreadProjection(threadId);
      assert.equal(projection.providerSessions.at(-1)?.status, "stopped");
      assert.equal((yield* Ref.get(state)).closeCount, 0);
    });

    yield* effect.pipe(
      Effect.provide(layerTest({ state, idleTimeoutMs: 1000, hangSessionScopeClose: true })),
    );
  }),
);

// Seeds a thread with a background command on a provider thread of the
// session it then opens, and one on a provider thread of another session.
const openSessionWithBackgroundCommand = (fixtureName: string) =>
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const idAllocator = yield* IdAllocator.IdAllocatorV2;
    const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
    const now = yield* DateTime.now;
    const threadId = yield* idAllocator.allocate.thread({
      fixtureName,
      projectId: yield* idAllocator.allocate.project({ fixtureName }),
    });
    const providerSessionId = yield* idAllocator.allocate.providerSession({
      providerInstanceId: modelSelection.instanceId,
      threadId,
    });
    const otherProviderSessionId = yield* idAllocator.allocate.providerSession({
      providerInstanceId: modelSelection.instanceId,
      threadId,
    });
    const pendingBackgroundTasks = [
      { taskId: "dev-server", kind: "command", description: "python3 -m http.server" },
    ] as const;
    const providerThreads = [
      {
        ...makeProviderThread({ idAllocator, threadId, providerSessionId, now }),
        pendingBackgroundTasks,
      },
      {
        ...makeProviderThread({
          idAllocator,
          threadId,
          providerSessionId: otherProviderSessionId,
          now,
          nativeThreadId: "native-thread-other-session",
        }),
        pendingBackgroundTasks,
      },
    ];
    const writeProviderThread = (payload: OrchestrationV2ProviderThread) =>
      Effect.gen(function* () {
        yield* eventSink.write({
          events: [
            {
              id: yield* idAllocator.allocate.event({ threadId }),
              type: "provider-thread.updated",
              threadId,
              driver: CODEX_DRIVER,
              occurredAt: now,
              payload,
            },
          ],
        });
      });
    yield* eventSink.write({
      events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
    });
    yield* Effect.forEach(providerThreads, writeProviderThread);
    const toolCall = (
      nativeItemId: string,
      providerThread: OrchestrationV2ProviderThread,
      status: "running" | "completed",
      startedAt: DateTime.Utc,
    ) =>
      ({
        id: idAllocator.derive.turnItemFromProviderItem({ driver: CODEX_DRIVER, nativeItemId }),
        threadId,
        runId: null,
        nodeId: null,
        providerThreadId: providerThread.id,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status,
        title: null,
        startedAt,
        completedAt: status === "completed" ? startedAt : null,
        updatedAt: startedAt,
        type: "dynamic_tool",
        toolName: "mcp__t3-code__t3_worktree_handoff",
        input: {},
      }) satisfies OrchestrationV2TurnItem;
    const cutOffNodeId = idAllocator.derive.nodeFromProviderItem({
      driver: CODEX_DRIVER,
      nativeItemId: "cut-off",
    });
    const seededToolCalls = {
      cutOff: { ...toolCall("cut-off", providerThreads[0]!, "running", now), nodeId: cutOffNodeId },
      finished: toolCall("finished", providerThreads[0]!, "completed", now),
      otherSession: toolCall("other-session", providerThreads[1]!, "running", now),
      // Started by a replacement session after the release.
      replacement: toolCall(
        "replacement",
        providerThreads[0]!,
        "running",
        DateTime.add(now, { hours: 1 }),
      ),
    };
    const writeToolCall = (payload: OrchestrationV2TurnItem) =>
      Effect.gen(function* () {
        yield* eventSink.write({
          events: [
            {
              id: yield* idAllocator.allocate.event({ threadId }),
              type: "turn-item.updated",
              threadId,
              driver: CODEX_DRIVER,
              occurredAt: now,
              payload,
            },
          ],
        });
      });
    yield* eventSink.write({
      events: [
        {
          id: yield* idAllocator.allocate.event({ threadId }),
          type: "node.updated",
          threadId,
          nodeId: cutOffNodeId,
          driver: CODEX_DRIVER,
          occurredAt: now,
          payload: {
            id: cutOffNodeId,
            threadId,
            runId: null,
            parentNodeId: null,
            rootNodeId: cutOffNodeId,
            kind: "tool_call",
            status: "running",
            countsForRun: true,
            providerThreadId: providerThreads[0]!.id,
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
    yield* Effect.forEach(Object.values(seededToolCalls), writeToolCall);
    const cutOffNodeStatus = Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const projection = yield* projectionStore.getThreadProjection(threadId);
      return projection.nodes.find((node) => node.id === cutOffNodeId)?.status;
    });
    // A background native subagent that outlived its completed run; Claude records no provider thread on it.
    const nativeSubagentRunId = idAllocator.derive.run({ threadId, ordinal: 1 });
    for (const nativeId of ["released", "otherSession", "otherAccount", "replacement"]) {
      const nativeSubagentId = idAllocator.derive.nodeFromProviderItem({
        driver: CODEX_DRIVER,
        nativeItemId: nativeId,
      });
      yield* eventSink.write({
        events: [
          {
            id: yield* idAllocator.allocate.event({ threadId }),
            type: "subagent.updated",
            threadId,
            occurredAt: now,
            payload: {
              id: nativeSubagentId,
              threadId,
              runId: nativeSubagentRunId,
              parentNodeId: idAllocator.derive.rootNode({ runId: nativeSubagentRunId }),
              origin: "provider_native",
              createdBy: "agent",
              driver: CODEX_DRIVER,
              providerInstanceId:
                nativeId === "otherAccount"
                  ? ProviderInstanceId.make("codex-alt")
                  : modelSelection.instanceId,
              providerThreadId: nativeId === "otherSession" ? providerThreads[1]!.id : null,
              childThreadId: null,
              nativeTaskRef: {
                driver: CODEX_DRIVER,
                nativeId,
                strength: "strong",
              },
              prompt: "sleep 150; echo done",
              title: "Background agent",
              model: null,
              status: "running",
              result: null,
              startedAt: nativeId === "replacement" ? DateTime.add(now, { minutes: 1 }) : now,
              completedAt: null,
              updatedAt: now,
            },
          },
        ],
      });
    }
    yield* manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });
    const nativeSubagentStatus = Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const projection = yield* projectionStore.getThreadProjection(threadId);
      return Object.fromEntries(
        projection.subagents.map((subagent) => [subagent.nativeTaskRef?.nativeId, subagent.status]),
      );
    });
    const toolCallStatus = (id: OrchestrationV2TurnItem["id"]) =>
      Effect.gen(function* () {
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const projection = yield* projectionStore.getThreadProjection(threadId);
        return projection.turnItems.find((item) => item.id === id)?.status;
      });
    const toolCalls = Effect.gen(function* () {
      const statusOf = (seeded: OrchestrationV2TurnItem) => toolCallStatus(seeded.id);
      return {
        cutOff: yield* statusOf(seededToolCalls.cutOff),
        finished: yield* statusOf(seededToolCalls.finished),
        otherSession: yield* statusOf(seededToolCalls.otherSession),
        replacement: yield* statusOf(seededToolCalls.replacement),
      };
    });
    const rosters = Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const projection = yield* projectionStore.getThreadProjection(threadId);
      return providerThreads.map((seeded) =>
        (
          projection.providerThreads.find((thread) => thread.id === seeded.id)
            ?.pendingBackgroundTasks ?? []
        ).map((task) => task.taskId),
      );
    });
    return {
      threadId,
      providerSessionId,
      providerThreads,
      writeProviderThread,
      rosters,
      seededToolCalls,
      writeToolCall,
      toolCalls,
      toolCallStatus,
      nativeSubagentStatus,
      cutOffNodeStatus,
    };
  });

// regression: #15993 a worktree handoff left its tool call running, so the thread stayed Waiting
it.effect.each(["detach", "stream failure", "provider stop", "early close"] as const)(
  "ProviderSessionManagerV2 clears background work after queued events drain on %s",
  (release) =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const effect = Effect.gen(function* () {
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const {
          threadId,
          providerSessionId,
          rosters,
          toolCalls,
          seededToolCalls,
          writeToolCall,
          nativeSubagentStatus,
          cutOffNodeStatus,
        } = yield* openSessionWithBackgroundCommand("provider-session-manager-detach-roster");
        const runtime = Option.getOrThrow(yield* manager.get(providerSessionId));
        const subscription = yield* runtime.subscribeEvents!;
        const consuming = yield* Deferred.make<void>();
        const resume = yield* Deferred.make<void>();
        const consumer = yield* subscription.events.pipe(
          Stream.tap(() =>
            Deferred.succeed(consuming, undefined).pipe(
              Effect.andThen(Deferred.await(resume)),
              Effect.andThen(writeToolCall(seededToolCalls.cutOff)),
            ),
          ),
          (events) => (release === "early close" ? events.pipe(Stream.take(1)) : events),
          Stream.runDrain,
          Effect.exit,
          Effect.forkScoped,
        );
        const queue = (yield* Ref.get(state)).eventQueues.get(String(providerSessionId))!;
        yield* Queue.offer(queue, {
          type: "provider_session.updated",
          driver: CODEX_DRIVER,
          providerSession: runtime.providerSession,
        });
        yield* Deferred.await(consuming);
        assert.deepStrictEqual(yield* rosters, [["dev-server"], ["dev-server"]]);

        const eventSink = yield* EventSink.EventSinkV2;
        const afterSequence = yield* eventSink.latestSequence({ threadId });
        if (release === "detach" || release === "early close") {
          yield* manager.detach({ providerSessionId, threadId, detail: "Workspace changed." });
        } else {
          if (release === "provider stop") {
            yield* Queue.offer(queue, {
              type: "provider_session.updated",
              driver: CODEX_DRIVER,
              providerSession: { ...runtime.providerSession, status: "stopped" },
            });
          }
          yield* Queue.end(queue);
        }
        const interrupts = (count: number) =>
          eventSink.stream({ threadId, afterSequence }).pipe(
            Stream.filter(
              ({ event }) =>
                event.type === "turn-item.updated" &&
                event.payload.id === seededToolCalls.cutOff.id &&
                event.payload.status === "interrupted",
            ),
            Stream.take(count),
            Stream.runDrain,
          );
        // A provider's own stop lets its last events be saved first, for a moment.
        if (release === "provider stop") yield* TestClock.adjust("2 seconds");
        yield* interrupts(1);
        yield* Deferred.succeed(resume, undefined);
        const consumed = yield* Fiber.join(consumer);
        assert.equal(
          Exit.isFailure(consumed),
          release !== "provider stop" && release !== "early close",
        );
        if (Exit.isFailure(consumed)) {
          const error = Cause.squash(consumed.cause);
          assert.isTrue(isProviderStreamError(error) && error.raisedByT3 === true);
        }
        yield* interrupts(2);

        assert.isTrue(Option.isNone(yield* manager.get(providerSessionId)));
        assert.deepStrictEqual(yield* rosters, [[], ["dev-server"]]);
        assert.deepStrictEqual(yield* toolCalls, {
          cutOff: "interrupted",
          finished: "completed",
          otherSession: "running",
          replacement: "running",
        });
        assert.equal(yield* cutOffNodeStatus, "interrupted");
        // regression: #36548 a native subagent the dead process ran stayed running after its run completed
        assert.deepStrictEqual(yield* nativeSubagentStatus, {
          released: "interrupted",
          otherAccount: "running",
          otherSession: "running",
          replacement: "running",
        });
      });

      yield* effect.pipe(
        Effect.provide(
          layerTest({ state, idleTimeoutMs: 60_000, capabilities: ExclusiveCapabilities }),
        ),
      );
    }),
);

it.effect("ProviderSessionManagerV2 checks liveness without delaying idle release", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const effect = Effect.gen(function* () {
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const { providerSessionId } = yield* openSessionWithBackgroundCommand(
        "provider-session-manager-is-live",
      );
      yield* TestClock.adjust("600 millis");
      assert.isTrue(yield* manager.isLive(providerSessionId));
      yield* TestClock.adjust("600 millis");
      yield* Effect.yieldNow;
      assert.isFalse(yield* manager.isLive(providerSessionId));
    });

    yield* effect.pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 1000 })));
  }),
);

it.effect("ProviderSessionManagerV2 clears the background roster of an idle-released session", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const effect = Effect.gen(function* () {
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const { providerSessionId, rosters } = yield* openSessionWithBackgroundCommand(
        "provider-session-manager-idle-roster",
      );
      assert.deepStrictEqual(yield* rosters, [["dev-server"], ["dev-server"]]);

      yield* TestClock.adjust("1 second");
      yield* Effect.yieldNow;

      assert.isTrue(Option.isNone(yield* manager.get(providerSessionId)));
      assert.deepStrictEqual(yield* rosters, [[], ["dev-server"]]);
    });

    yield* effect.pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 1000 })));
  }),
);

it.effect.each(["a runtime whose tasks can outlive it", "server shutdown"] as const)(
  "ProviderSessionManagerV2 keeps the background work after the release of %s",
  (release) =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const effect = Effect.gen(function* () {
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const { providerSessionId, rosters, toolCalls, nativeSubagentStatus } =
          yield* openSessionWithBackgroundCommand("provider-session-manager-outliving-roster");

        yield* release === "server shutdown"
          ? manager.release({ providerSessionId, reason: "server_shutdown" })
          : manager.close(providerSessionId);

        assert.deepStrictEqual(yield* rosters, [["dev-server"], ["dev-server"]]);
        assert.equal((yield* toolCalls).cutOff, "running");
        assert.equal((yield* nativeSubagentStatus).released, "running");
      });

      yield* effect.pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 60_000,
            ...(release === "server shutdown" ? {} : { backgroundTasksEndWithProcess: false }),
          }),
        ),
      );
    }),
);

it.effect(
  "ProviderSessionManagerV2 keeps background tasks a replacement reports during release",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const scopeCloseReached = yield* Deferred.make<void>();
      const effect = Effect.gen(function* () {
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const { providerSessionId, providerThreads, writeProviderThread, rosters } =
          yield* openSessionWithBackgroundCommand("provider-session-manager-replacement-roster");
        const release = yield* manager.close(providerSessionId).pipe(Effect.forkChild);

        // While the old process closes, a replacement session with the same id
        // reports a task of its own next to the dead one.
        yield* Deferred.await(scopeCloseReached);
        yield* writeProviderThread({
          ...providerThreads[0]!,
          pendingBackgroundTasks: [
            ...providerThreads[0]!.pendingBackgroundTasks,
            { taskId: "replacement-task", kind: "command" },
          ],
        });
        yield* TestClock.adjust("30 seconds");
        yield* Fiber.join(release);

        assert.deepStrictEqual(yield* rosters, [["replacement-task"], ["dev-server"]]);
      });

      yield* effect.pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 60_000,
            hangSessionScopeClose: true,
            scopeCloseReached,
          }),
        ),
      );
    }),
);

it.effect.each(["stalled", "interrupted"] as const)(
  "a replacement waits before starting a program and survives a late roster read (%s)",
  (scenario) =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const reading = yield* Deferred.make<void>();
      const back = yield* Deferred.make<void>();
      const armed = yield* Ref.make(false);
      yield* Effect.gen(function* () {
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const {
          threadId,
          providerSessionId,
          providerThreads,
          writeProviderThread,
          rosters,
          toolCalls,
          nativeSubagentStatus,
        } = yield* openSessionWithBackgroundCommand("provider-session-manager-wedged-roster");
        const eventSink = yield* EventSink.EventSinkV2;
        const afterSequence = yield* eventSink.latestSequence({ threadId });
        yield* Ref.set(armed, true);
        const closing = yield* manager.close(providerSessionId).pipe(Effect.forkScoped);
        yield* Deferred.await(reading);
        const open = manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });
        if (scenario === "interrupted") {
          const cancelled = yield* open.pipe(Effect.forkScoped);
          yield* TestClock.adjust("1 second");
          yield* Fiber.interrupt(cancelled);
        }
        const replacement = yield* open.pipe(Effect.forkScoped);
        yield* TestClock.adjust("5 seconds");
        const started = (yield* Ref.get(state)).openCount;
        const visible = Option.isSome(yield* manager.get(providerSessionId));
        yield* TestClock.adjust("15 seconds");
        assert.isDefined(replacement.pollUnsafe());
        yield* Fiber.join(replacement);
        // A replacement can open while the old session's recovery writes are in flight.
        // Both must commit without releasing the stuck read or advancing time again.
        const changes = eventSink.stream({ threadId, afterSequence });
        yield* changes.pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "provider-thread.updated" &&
              event.payload.id === providerThreads[0]!.id &&
              event.payload.pendingBackgroundTasks?.length === 0,
          ),
          Stream.take(1),
          Stream.runDrain,
        );
        yield* changes.pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "subagent.updated" &&
              event.payload.nativeTaskRef?.nativeId === "released" &&
              event.payload.status === "interrupted",
          ),
          Stream.take(1),
          Stream.runDrain,
        );
        assert.deepStrictEqual(yield* rosters, [[], ["dev-server"]]);
        assert.deepStrictEqual(yield* toolCalls, {
          cutOff: "interrupted",
          finished: "completed",
          otherSession: "running",
          replacement: "running",
        });
        assert.deepStrictEqual(yield* nativeSubagentStatus, {
          released: "interrupted",
          otherAccount: "running",
          otherSession: "running",
          replacement: "running",
        });
        yield* writeProviderThread({
          ...providerThreads[0]!,
          pendingBackgroundTasks: [{ taskId: "new-task", kind: "command" }],
        });
        yield* Deferred.succeed(back, undefined);
        yield* Fiber.join(closing);
        assert.deepStrictEqual((yield* rosters)[0], ["new-task"]);
        assert.equal(started, 1);
        assert.isFalse(visible);
        assert.equal((yield* Ref.get(state)).openCount, 2);
      }).pipe(
        Effect.ensuring(Deferred.succeed(back, undefined)),
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 60_000,
            backgroundTasksEndWithProcess: true,
            beforeGetThreadRecords: ({ fields }) =>
              Effect.gen(function* () {
                if (fields.includes("providerThreads") && (yield* Ref.getAndSet(armed, false))) {
                  yield* Deferred.succeed(reading, undefined);
                  yield* Deferred.await(back).pipe(Effect.uninterruptible);
                }
              }),
          }),
        ),
      );
    }).pipe(Effect.scoped),
);

it.effect.each(["unchanged", "reported again", "clock moved back"] as const)(
  "a release recovers after storage stalls past replacement open (roster %s)",
  (roster) =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const reading = yield* Deferred.make<void>();
      const back = yield* Deferred.make<void>();
      let stalled = false;
      yield* Effect.gen(function* () {
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const {
          threadId,
          providerSessionId,
          providerThreads,
          writeProviderThread,
          rosters,
          toolCalls,
          seededToolCalls,
        } = yield* openSessionWithBackgroundCommand("provider-session-manager-storage-stall");
        const eventSink = yield* EventSink.EventSinkV2;
        const afterSequence = yield* eventSink.latestSequence({ threadId });
        stalled = true;
        const closing = yield* manager.close(providerSessionId).pipe(Effect.forkScoped);
        yield* Deferred.await(reading);
        const replacement = yield* manager
          .open({ threadId, providerSessionId, modelSelection, runtimePolicy })
          .pipe(Effect.forkScoped);
        yield* TestClock.adjust("11 seconds");
        assert.isDefined(replacement.pollUnsafe());
        yield* Fiber.join(replacement);
        // Some opens release an idle program while holding the open lock.
        assert.isDefined(closing.pollUnsafe());
        yield* Fiber.join(closing);
        if (roster !== "unchanged") {
          // The replacement is allowed to use the same native task id.
          yield* writeProviderThread({
            ...providerThreads[0]!,
            updatedAt:
              roster === "clock moved back" ? providerThreads[0]!.updatedAt : yield* DateTime.now,
          });
        }
        yield* Deferred.succeed(back, undefined);
        yield* eventSink.stream({ threadId, afterSequence }).pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "turn-item.updated" &&
              event.payload.id === seededToolCalls.cutOff.id &&
              event.payload.status === "interrupted",
          ),
          Stream.take(1),
          Stream.runDrain,
        );
        assert.deepStrictEqual(yield* rosters, [
          roster === "unchanged" ? [] : ["dev-server"],
          ["dev-server"],
        ]);
        assert.equal((yield* toolCalls).cutOff, "interrupted");
        assert.equal((yield* toolCalls).replacement, "running");
      }).pipe(
        Effect.ensuring(Deferred.succeed(back, undefined)),
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 60_000,
            backgroundTasksEndWithProcess: true,
            beforeGetThreadRecords: ({ fields }) =>
              Effect.gen(function* () {
                if (stalled && fields.includes("providerThreads")) {
                  yield* Deferred.succeed(reading, undefined);
                  yield* Deferred.await(back);
                }
              }),
          }),
        ),
      );
    }).pipe(Effect.scoped),
);

it.effect.each([1_000, 0, -30_000])(
  "a normal release does not clear a replacement task that reuses the same native task id (clock offset %i ms)",
  (milliseconds) =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const beforeUnchangedWrite = yield* Ref.make<Effect.Effect<void>>(Effect.void);
      yield* Effect.gen(function* () {
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const { threadId, providerSessionId, providerThreads, writeProviderThread, rosters } =
          yield* openSessionWithBackgroundCommand("provider-session-manager-reused-task-id");
        yield* Ref.set(
          beforeUnchangedWrite,
          Effect.gen(function* () {
            if (milliseconds > 0) yield* TestClock.adjust(milliseconds);
            yield* manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });
            yield* writeProviderThread({
              ...providerThreads[0]!,
              updatedAt: DateTime.add(yield* DateTime.now, {
                milliseconds: Math.min(0, milliseconds),
              }),
            });
          }).pipe(Effect.orDie),
        );
        if (milliseconds <= 0) yield* TestClock.adjust("10 seconds");
        yield* manager.close(providerSessionId);
        assert.deepStrictEqual((yield* rosters)[0], ["dev-server"]);
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 60_000,
            backgroundTasksEndWithProcess: true,
            beforeUnchangedWrite,
          }),
        ),
      );
    }).pipe(Effect.scoped),
);

it.effect.each([
  "alone",
  "replacement",
  "clock moved back",
  "clock moved back before crash",
  "replacement after clock moved back",
  "replacement reported a new roster",
] as const)(
  "a crashed session still reports lost work on the right turn after a roster timeout (%s)",
  (scenario) =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const reading = yield* Deferred.make<void>();
      const back = yield* Deferred.make<void>();
      const recording = yield* Deferred.make<Fiber.Fiber<unknown, unknown>>();
      let stalled = false;
      yield* Effect.gen(function* () {
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const { threadId, providerSessionId, providerThreads, writeProviderThread, rosters } =
          yield* openSessionWithBackgroundCommand("provider-session-manager-stalled-crash-note");
        const clock = yield* DateTime.now;
        // The turn and roster were stored before the system clock was set back.
        const moved =
          scenario === "clock moved back before crash" ||
          scenario === "replacement after clock moved back";
        const replaced = scenario !== "alone" && scenario !== "clock moved back before crash";
        const now = moved ? DateTime.add(clock, { minutes: 1 }) : clock;
        yield* writeProviderThread({
          ...providerThreads[0]!,
          updatedAt: now,
          pendingBackgroundTasks: [
            { ...providerThreads[0]!.pendingBackgroundTasks[0]!, wakesAgent: true },
          ],
        });
        const runId = idAllocator.derive.run({ threadId, ordinal: 1 });
        const rootNodeId = idAllocator.derive.rootNode({ runId });
        yield* eventSink.write({
          events: [
            {
              id: yield* idAllocator.allocate.event({ threadId }),
              type: "run.created",
              threadId,
              runId,
              nodeId: rootNodeId,
              driver: CODEX_DRIVER,
              occurredAt: now,
              payload: {
                id: runId,
                threadId,
                ordinal: 1,
                providerInstanceId: modelSelection.instanceId,
                modelSelection,
                providerThreadId: providerThreads[0]!.id,
                userMessageId: MessageId.make(
                  "message:provider-session-manager-stalled-crash-note",
                ),
                rootNodeId,
                activeAttemptId: null,
                status: "completed",
                requestedAt: now,
                startedAt: now,
                completedAt: now,
                checkpointId: null,
                contextHandoffId: null,
              },
            },
          ],
        });
        const afterSequence = yield* eventSink.latestSequence({ threadId });
        const replacementId = idAllocator.derive.run({ threadId, ordinal: 2 });
        stalled = true;
        const releasing = yield* manager
          .release({ providerSessionId, reason: "runtime_error" })
          .pipe(Effect.forkScoped);
        yield* Deferred.await(reading);
        yield* TestClock.adjust("11 seconds");
        yield* Fiber.join(releasing);
        if (replaced) {
          yield* manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });
          const at = scenario === "replacement" ? yield* DateTime.now : clock;
          if (scenario === "replacement reported a new roster") {
            yield* writeProviderThread({
              ...providerThreads[0]!,
              updatedAt: at,
              pendingBackgroundTasks: [{ taskId: "new-task", kind: "command" }],
            });
          }
          const { runs } = yield* projectionStore.getThreadRecords(threadId, ["runs"]);
          yield* eventSink.write({
            events: [
              {
                id: yield* idAllocator.allocate.event({ threadId }),
                type: "run.created",
                threadId,
                runId: replacementId,
                driver: CODEX_DRIVER,
                occurredAt: at,
                payload: {
                  ...runs[0]!,
                  id: replacementId,
                  ordinal: 2,
                  userMessageId: MessageId.make("message:replacement"),
                  rootNodeId: idAllocator.derive.rootNode({ runId: replacementId }),
                  requestedAt: at,
                  startedAt: at,
                  completedAt: at,
                },
              },
            ],
          });
        }
        yield* Deferred.succeed(back, undefined);
        assert.isTrue(Exit.isSuccess(yield* Fiber.await(yield* Deferred.await(recording))));
        const reports = yield* eventSink
          .stream({
            threadId,
            afterSequence,
            throughSequence: yield* eventSink.latestSequence({ threadId }),
            eventType: "run.background-work-cancelled",
          })
          .pipe(
            Stream.map(({ event }) => event.runId),
            Stream.runCollect,
          );
        assert.deepStrictEqual(Array.from(reports), [runId]);
        const { runs } = yield* projectionStore.getThreadRecords(threadId, ["runs"]);
        const lostIds =
          runs
            .find((run) => run.id === runId)
            ?.restartCancelledBackgroundWork?.map((work) => work.id) ?? [];
        if (scenario === "replacement reported a new roster") {
          assert.deepStrictEqual((yield* rosters)[0], ["new-task"]);
          assert.notInclude(lostIds, "new-task");
        } else {
          assert.deepStrictEqual((yield* rosters)[0], []);
          assert.include(lostIds, "dev-server");
        }
        assert.isDefined(runs.find((run) => run.id === runId)?.restartCancelledBackgroundWork);
        assert.isUndefined(
          runs.find((run) => run.id === replacementId)?.restartCancelledBackgroundWork,
        );
        assert.isTrue(
          Option.isNone(yield* outbox.get(`effect:restart-continuation:${replacementId}`)),
        );
        assert.deepStrictEqual(
          Option.getOrUndefined(yield* outbox.get(`effect:restart-continuation:${runId}`))?.request,
          !replaced ? { type: "provider-runtime.continue", sourceRunId: runId } : undefined,
        );
      }).pipe(
        Effect.ensuring(Deferred.succeed(back, undefined)),
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 60_000,
            backgroundTasksEndWithProcess: true,
            beforeGetThreadRecords: ({ fields }) =>
              Effect.gen(function* () {
                // Join the delayed cleanup even when no report is saved.
                if (stalled && fields.includes("runs") && fields.includes("turnItems"))
                  yield* Deferred.succeed(recording, Fiber.getCurrent()!);
                if (stalled && fields.includes("providerThreads")) {
                  yield* Deferred.succeed(reading, undefined);
                  yield* Deferred.await(back);
                }
              }),
          }),
        ),
      );
    }).pipe(Effect.scoped),
);

it.effect(
  "a replacement keeps its background work though the old session is still being read",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const reading = yield* Deferred.make<void>();
      const back = yield* Deferred.make<void>();
      const armed = yield* Ref.make(false);
      yield* Effect.gen(function* () {
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const { threadId, providerSessionId, providerThreads, writeProviderThread, rosters } =
          yield* openSessionWithBackgroundCommand("provider-session-manager-slow-roster");
        yield* Ref.set(armed, true);
        const signOut = yield* manager
          .closeInstance(modelSelection.instanceId)
          .pipe(Effect.forkScoped);
        yield* Deferred.await(reading);
        yield* TestClock.adjust("40 seconds");
        yield* Fiber.join(signOut);
        // The program is gone, but what it left behind has not been read yet.
        const replacement = yield* manager
          .open({ threadId, providerSessionId, modelSelection, runtimePolicy })
          .pipe(
            Effect.andThen(
              writeProviderThread({
                ...providerThreads[0]!,
                pendingBackgroundTasks: [{ taskId: "replacement-task", kind: "command" }],
              }),
            ),
            Effect.forkScoped,
          );
        // Unless it waits, it has reported its work by now.
        yield* TestClock.adjust("5 seconds");
        yield* Deferred.succeed(back, undefined);
        yield* Fiber.join(replacement);
        yield* TestClock.adjust("5 seconds");
        assert.deepStrictEqual((yield* rosters)[0], ["replacement-task"]);
      }).pipe(
        Effect.ensuring(Deferred.succeed(back, undefined)),
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 60_000,
            backgroundTasksEndWithProcess: true,
            beforeGetThreadRecords: ({ fields }) =>
              Effect.gen(function* () {
                if (fields.includes("providerThreads") && (yield* Ref.getAndSet(armed, false))) {
                  yield* Deferred.succeed(reading, undefined);
                  yield* Deferred.await(back);
                }
              }),
          }),
        ),
      );
    }).pipe(Effect.scoped),
);

it.effect("a timed-out roster read still clears stale tasks when no replacement opened", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const reading = yield* Deferred.make<void>();
    const back = yield* Deferred.make<void>();
    const armed = yield* Ref.make(false);
    const cleanupDone = yield* Deferred.make<void>();
    yield* Effect.gen(function* () {
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const { providerSessionId, providerThreads, writeProviderThread, rosters } =
        yield* openSessionWithBackgroundCommand("provider-session-manager-timeout-no-replace");
      yield* Ref.set(armed, true);
      const releasing = yield* manager
        .release({ providerSessionId, reason: "manual_shutdown" })
        .pipe(Effect.forkScoped);
      yield* Deferred.await(reading);
      // A late update from the dying session lands after rosterSequence while the read is stalled
      // (with updatedAt <= releasedAt, e.g. same millisecond as release).
      yield* writeProviderThread({
        ...providerThreads[0]!,
        nativeMetadata: { itemIdentityVersion: 2 },
      });
      // Cross the 10-second awaitRoster timeout so release forks background cleanup and finishes
      // writeReleaseRecords before the recovery read completes.
      yield* TestClock.adjust("15 seconds");
      yield* Fiber.join(releasing);
      // Unblock recovery with no replacement session ever opened.
      yield* Deferred.succeed(back, undefined);
      yield* Deferred.await(cleanupDone);
      yield* TestClock.adjust("1 second");
      assert.deepStrictEqual((yield* rosters)[0], []);
    }).pipe(
      Effect.ensuring(Deferred.succeed(back, undefined)),
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 60_000,
          backgroundTasksEndWithProcess: true,
          beforeGetThreadRecords: ({ fields }) =>
            Effect.gen(function* () {
              if (fields.includes("providerThreads")) {
                if (yield* Ref.getAndSet(armed, false)) {
                  yield* Deferred.succeed(reading, undefined);
                  yield* Deferred.await(back);
                } else if (Deferred.isDoneUnsafe(reading)) {
                  yield* Deferred.await(back);
                  yield* Deferred.succeed(cleanupDone, undefined);
                }
              }
            }),
        }),
      ),
    );
  }).pipe(Effect.scoped),
);

// regression: #40147 a provider process exit lost settled runs' background work with no note or wake
it.effect.each([
  "runtime failure",
  "replacement",
  "detach",
  "native child",
  "silent shell",
  "awaited shell",
  "failed turn",
] as const)(
  "ProviderSessionManagerV2 records lost work and wakes only an awaiting run (%s)",
  (release) =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const beforeUnchangedWrite = yield* Ref.make<Effect.Effect<void>>(Effect.void);
      const effect = Effect.gen(function* () {
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const {
          threadId,
          providerSessionId,
          providerThreads,
          seededToolCalls,
          writeToolCall,
          writeProviderThread,
        } = yield* openSessionWithBackgroundCommand("provider-session-manager-exit-note");
        const shellOnly =
          release === "silent shell" || release === "awaited shell" || release === "native child";
        const now = yield* DateTime.now;
        if (shellOnly)
          yield* writeToolCall({
            ...seededToolCalls.cutOff,
            status: "completed",
            completedAt: now,
          });
        if (release === "awaited shell") {
          const provider = providerThreads[0]!;
          yield* writeProviderThread({
            ...provider,
            pendingBackgroundTasks: [{ ...provider.pendingBackgroundTasks[0]!, wakesAgent: true }],
          });
        }
        const runId = idAllocator.derive.run({ threadId, ordinal: 1 });
        const rootNodeId = idAllocator.derive.rootNode({ runId });
        yield* eventSink.write({
          events: [
            {
              id: yield* idAllocator.allocate.event({ threadId }),
              type: "run.created",
              threadId,
              runId,
              nodeId: rootNodeId,
              driver: CODEX_DRIVER,
              occurredAt: now,
              payload: {
                id: runId,
                threadId,
                ordinal: 1,
                providerInstanceId: modelSelection.instanceId,
                modelSelection,
                providerThreadId: providerThreads[0]!.id,
                userMessageId: MessageId.make("message:provider-session-manager-exit-note"),
                rootNodeId,
                activeAttemptId: null,
                status: release === "failed turn" ? "failed" : "completed",
                requestedAt: now,
                startedAt: now,
                completedAt: now,
                checkpointId: null,
                contextHandoffId: null,
              },
            },
          ],
        });
        const childItemId = TurnItemId.make("turn-item:child-loss");
        if (release === "native child") {
          const child = makeProviderThread({
            idAllocator,
            threadId,
            providerSessionId,
            now,
            nativeThreadId: "native-child",
          });
          yield* writeProviderThread(child);
          const subagentId = idAllocator.derive.nodeFromProviderItem({
            driver: CODEX_DRIVER,
            nativeItemId: "released",
          });
          yield* writeToolCall({
            ...seededToolCalls.cutOff,
            id: childItemId,
            runId,
            nodeId: subagentId,
            ordinal: 3,
            providerThreadId: child.id,
            nativeItemRef: { driver: CODEX_DRIVER, nativeId: "call:released", strength: "strong" },
            type: "subagent",
            subagentId,
            origin: "provider_native",
            driver: CODEX_DRIVER,
            providerInstanceId: modelSelection.instanceId,
            childThreadId: null,
            title: "Audit",
            prompt: "Check the code",
            result: null,
          });
        }
        const expectedWork: ReadonlyArray<OrchestrationV2RestartCancelledBackgroundWork> = [
          {
            kind: "shell",
            label: "python3 -m http.server (id dev-server)",
            id: "dev-server",
            providerExited: true,
            ...(release === "awaited shell" ? { wakesAgent: true } : {}),
          },
          ...(release === "native child"
            ? [
                {
                  kind: "subagent" as const,
                  label: "Audit (id native-child)",
                  id: childItemId,
                  providerExited: true as const,
                },
              ]
            : []),
          ...(shellOnly
            ? []
            : [
                {
                  kind: "task" as const,
                  providerExited: true as const,
                  label: "mcp__t3-code__t3_worktree_handoff",
                  id: seededToolCalls.cutOff.id,
                },
              ]),
        ];
        // Seed 715022. The replacement finishes a turn while the old process is
        // closing. The crash report belongs to the original turn and must not
        // wake the replacement.
        const replacementId = idAllocator.derive.run({ threadId, ordinal: 2 });
        if (release === "replacement") {
          const { runs } = yield* projectionStore.getThreadRecords(threadId, ["runs"]);
          yield* Ref.set(
            beforeUnchangedWrite,
            Effect.gen(function* () {
              yield* TestClock.adjust("8 millis");
              yield* manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });
              const at = yield* DateTime.now;
              yield* eventSink.write({
                events: [
                  {
                    id: yield* idAllocator.allocate.event({ threadId }),
                    type: "run.created",
                    threadId,
                    runId: replacementId,
                    driver: CODEX_DRIVER,
                    occurredAt: at,
                    payload: {
                      ...runs[0]!,
                      id: replacementId,
                      ordinal: 2,
                      userMessageId: MessageId.make("message:replacement"),
                      rootNodeId: idAllocator.derive.rootNode({ runId: replacementId }),
                      requestedAt: at,
                      startedAt: at,
                      completedAt: at,
                    },
                  },
                ],
              });
            }).pipe(Effect.orDie),
          );
        }
        const continuation = outbox.get(`effect:restart-continuation:${runId}`);
        if (release === "detach") {
          yield* manager.detach({ providerSessionId, threadId, detail: "Workspace changed." });
        } else {
          yield* manager.release({ providerSessionId, reason: "runtime_error" });
        }
        assert.deepStrictEqual(
          Option.getOrUndefined(yield* continuation)?.request,
          release === "runtime failure" || release === "awaited shell" || release === "native child"
            ? {
                type: "provider-runtime.continue",
                sourceRunId: runId,
              }
            : undefined,
        );
        const { runs } = yield* projectionStore.getThreadRecords(threadId, ["runs"]);
        if (release === "replacement") {
          const newer = runs.find((run) => run.id === replacementId);
          assert.isDefined(newer);
          assert.isUndefined(newer?.restartCancelledBackgroundWork);
          assert.isTrue(
            Option.isNone(yield* outbox.get(`effect:restart-continuation:${replacementId}`)),
          );
        }
        assert.deepStrictEqual(
          runs.find((run) => run.id === runId)?.restartCancelledBackgroundWork,
          release === "detach" ? undefined : expectedWork,
        );
      });

      yield* effect.pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 60_000,
            capabilities: ExclusiveCapabilities,
            beforeUnchangedWrite,
          }),
        ),
      );
    }),
);

it.effect("a database locked for a moment does not lose the note about ended background work", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    yield* Effect.gen(function* () {
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const { threadId, providerSessionId, providerThreads } =
        yield* openSessionWithBackgroundCommand("provider-session-manager-locked-note");
      const now = yield* DateTime.now;
      const runId = idAllocator.derive.run({ threadId, ordinal: 1 });
      yield* eventSink.write({
        events: [
          {
            id: yield* idAllocator.allocate.event({ threadId }),
            type: "run.created",
            threadId,
            runId,
            driver: CODEX_DRIVER,
            occurredAt: now,
            payload: {
              id: runId,
              threadId,
              ordinal: 1,
              providerInstanceId: modelSelection.instanceId,
              modelSelection,
              providerThreadId: providerThreads[0]!.id,
              userMessageId: MessageId.make("message:provider-session-manager-locked-note"),
              rootNodeId: null,
              activeAttemptId: null,
              status: "completed",
              requestedAt: now,
              startedAt: now,
              completedAt: now,
              checkpointId: null,
              contextHandoffId: null,
            },
          },
        ],
      });
      const session = Option.getOrThrow(yield* manager.get(providerSessionId));
      const subscription = yield* session.subscribeEvents!;
      const queue = (yield* Ref.get(state)).eventQueues.get(String(providerSessionId))!;
      yield* Queue.offer(queue, {
        type: "background_work.lost",
        driver: CODEX_DRIVER,
        threadId,
        providerThreadId: providerThreads[0]!.id,
        tasks: [{ taskId: "tests", kind: "command", description: "pnpm test", wakesAgent: true }],
      });
      // The pump gets to this only when the note before it is saved.
      yield* Queue.offer(queue, {
        type: "provider_thread.updated",
        driver: CODEX_DRIVER,
        providerThread: providerThreads[0]!,
      });
      const next = yield* subscription.events.pipe(Stream.runHead, Effect.exit);
      assert.isTrue(Exit.isSuccess(next), "the note's write ended the agent's session");
      const { runs } = yield* projectionStore.getThreadRecords(threadId, ["runs"]);
      assert.deepEqual(
        runs[0]?.restartCancelledBackgroundWork?.map((work) => work.id),
        ["tests"],
      );
    }).pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 60_000,
          capabilities: ExclusiveCapabilities,
          lockedNoteWrites: true,
        }),
      ),
    );
  }),
);

it.effect("ProviderSessionManagerV2 keeps provider updates that land while release clears", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const beforeUnchangedWrite = yield* Ref.make<Effect.Effect<void>>(Effect.void);
    const beforeTurnItemsWrite = yield* Ref.make<ReadonlyArray<Effect.Effect<void>>>([]);
    const effect = Effect.gen(function* () {
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const {
        providerSessionId,
        providerThreads,
        writeProviderThread,
        rosters,
        seededToolCalls,
        writeToolCall,
        toolCallStatus,
      } = yield* openSessionWithBackgroundCommand("provider-session-manager-raced-roster");
      // Before each of the first four cleanup writes, one of these calls completes late. The
      // completion must win, and the conflicts must not stop the open calls from being interrupted.
      const lateCompleted = ["late-1", "late-2", "late-3", "late-4"].map((name) => ({
        ...seededToolCalls.cutOff,
        id: TurnItemId.make(`turn-item:${name}`),
      }));
      // Read after the late calls, so one write for all items would run out of tries first.
      const lastOpen = { ...seededToolCalls.cutOff, id: TurnItemId.make("turn-item:last-open") };
      yield* Effect.forEach([...lateCompleted, lastOpen], writeToolCall);
      const storedLate = {
        ...seededToolCalls.cutOff,
        id: TurnItemId.make("turn-item:stored-late"),
      };
      const storedInCleanPass = {
        ...seededToolCalls.cutOff,
        id: TurnItemId.make("turn-item:stored-in-clean-pass"),
      };
      const complete = (item: OrchestrationV2TurnItem) =>
        writeToolCall({ ...item, status: "completed" });
      // One hook runs before each cleanup write. The first pass writes the cut-off call, the
      // four late calls and the last open call; the second pass writes the cut-off call again
      // and the call stored late; the third pass writes the call stored in the clean pass.
      yield* Ref.set(
        beforeTurnItemsWrite,
        [
          // The cut-off call gets an update that keeps it open, so it needs a second pass, and
          // the dead session stores one more call.
          complete(lateCompleted[0]!).pipe(
            Effect.andThen(writeToolCall({ ...seededToolCalls.cutOff, title: "late output" })),
            Effect.andThen(writeToolCall(storedLate)),
          ),
          complete(lateCompleted[1]!),
          complete(lateCompleted[2]!),
          complete(lateCompleted[3]!),
          Effect.void,
          Effect.void,
          // The second pass has no conflict, but one more call lands during it.
          writeToolCall(storedInCleanPass),
        ].map(Effect.orDie),
      );
      const seeded = providerThreads[0]!;
      yield* Ref.set(
        beforeUnchangedWrite,
        writeProviderThread({
          ...seeded,
          pendingBackgroundTasks: [
            ...seeded.pendingBackgroundTasks,
            { taskId: "replacement-task", kind: "command" },
          ],
        }).pipe(Effect.orDie),
      );

      yield* manager.close(providerSessionId);

      assert.deepStrictEqual(yield* rosters, [["replacement-task"], ["dev-server"]]);
      const statuses = Object.fromEntries(
        yield* Effect.forEach(
          [seededToolCalls.cutOff, ...lateCompleted, lastOpen, storedLate, storedInCleanPass],
          (item) => toolCallStatus(item.id).pipe(Effect.map((status) => [item.id, status])),
        ),
      );
      assert.deepStrictEqual(statuses, {
        [seededToolCalls.cutOff.id]: "interrupted",
        ...Object.fromEntries(lateCompleted.map((item) => [item.id, "completed"])),
        [lastOpen.id]: "interrupted",
        [storedLate.id]: "interrupted",
        [storedInCleanPass.id]: "interrupted",
      });
    });

    yield* effect.pipe(
      Effect.provide(
        layerTest({ state, idleTimeoutMs: 60_000, beforeUnchangedWrite, beforeTurnItemsWrite }),
      ),
    );
  }),
);

it.effect(
  "ProviderSessionManagerV2 respects a cache hold separately from pending background work and releases at its end",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      yield* Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        const ids = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("keep-warm-hold");
        const providerSessionId = yield* ids.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });
        yield* sink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator: ids, threadId, now })],
        });
        const runtime = yield* manager.open({
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        yield* TestClock.adjust("30 minutes");
        assert.isTrue(yield* manager.isLive(providerSessionId));
        assert.isFalse(yield* runtime.hasPendingBackgroundWork!);
        yield* TestClock.adjust("100 minutes");
        assert.isFalse(yield* manager.isLive(providerSessionId));
        assert.equal((yield* Ref.get(state)).closeCount, 1);
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 30 * 60_000,
            keepWarmHoldUntil: Effect.succeed(130 * 60_000),
            hasPendingBackgroundWork: Effect.succeed(false),
          }),
        ),
      );
    }),
);

it.effect("keeps an idle session alive while its runtime holds skill hooks", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const held = yield* Ref.make(true);
    yield* Effect.gen(function* () {
      const { manager, providerSessionId, runtime } = yield* openIdleJobSession;
      yield* TestClock.adjust("30 hours");
      assert.isTrue(yield* manager.isLive(providerSessionId));
      assert.isFalse(yield* runtime.hasPendingBackgroundWork!);
      yield* Ref.set(held, false);
      yield* TestClock.adjust("30 minutes");
      assert.isFalse(yield* manager.isLive(providerSessionId));
      assert.equal((yield* Ref.get(state)).closeCount, 1);
    }).pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 30 * 60_000,
          holdsSkillHooks: Ref.get(held),
          hasPendingBackgroundWork: Effect.succeed(false),
        }),
      ),
    );
  }),
);

const openIdleJobSession = Effect.gen(function* () {
  const eventSink = yield* EventSink.EventSinkV2;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const now = yield* DateTime.now;
  const threadId = ThreadId.make("thread:idle-jobs");
  const providerSessionId = yield* idAllocator.allocate.providerSession({
    providerInstanceId: modelSelection.instanceId,
    threadId,
  });
  yield* eventSink.write({
    events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
  });
  const runtime = yield* manager.open({
    threadId,
    providerSessionId,
    modelSelection,
    runtimePolicy,
  });
  return { manager, providerSessionId, runtime };
});

const captureIdleWarnings = (warnings: Array<ReadonlyArray<unknown>>) =>
  Logger.layer([
    Logger.make(({ logLevel, message }) => {
      if (logLevel === "Warn" && Array.isArray(message)) warnings.push(message);
    }),
  ]);

it.effect("warns once about the Codex commands keeping an idle session past four hours", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const warnings: Array<ReadonlyArray<unknown>> = [];
    const hour = 60 * 60_000;
    yield* Effect.gen(function* () {
      yield* TestClock.setTime(2 * hour);
      const { manager, providerSessionId } = yield* openIdleJobSession;
      yield* TestClock.adjust("3 hours");
      assert.isEmpty(warnings);
      yield* TestClock.adjust("3 hours");
      assert.isTrue(yield* manager.isLive(providerSessionId));
      assert.deepEqual(warnings, [
        [
          "orchestration-v2.driver-session.commands-still-running",
          { providerSessionId, commandCount: 2, oldestCommandAgeMs: 5 * hour },
        ],
      ]);
    }).pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: hour,
          hasPendingBackgroundWork: Effect.succeed(true),
          backgroundJobs: Effect.succeed([
            { startedAtMs: 0 },
            { command: true, startedAtMs: 2 * hour },
            { command: true, startedAtMs: hour },
          ]),
        }).pipe(Layer.provideMerge(captureIdleWarnings(warnings))),
      ),
    );
  }),
);

it.effect.each(["silent", "recurring", "live job", "unresponsive"] as const)(
  "releases a process-bound session after 24 hours of provider silence (%s)",
  (scenario) =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const warnings: Array<ReadonlyArray<unknown>> = [];
      const hour = 60 * 60_000;
      let live = scenario === "live job";
      let probes = 0;
      yield* Effect.gen(function* () {
        const { manager, providerSessionId, runtime } = yield* openIdleJobSession;
        yield* TestClock.adjust("23 hours");
        assert.isTrue(yield* manager.isLive(providerSessionId));
        assert.equal(probes, 0);
        if (scenario === "recurring") {
          const subscription = yield* runtime.subscribeEvents!;
          const queue = (yield* Ref.get(state)).eventQueues.get(String(providerSessionId))!;
          yield* Queue.offer(queue, {
            type: "provider_session.updated",
            driver: CODEX_DRIVER,
            providerSession: runtime.providerSession,
          });
          yield* subscription.events.pipe(Stream.runHead);
          yield* TestClock.adjust("23 hours");
          assert.isTrue(yield* manager.isLive(providerSessionId));
          assert.equal(probes, 0);
        }
        yield* TestClock.adjust("30 minutes");
        // A server-side lookup is not a sign of life from the provider.
        if (scenario === "silent") yield* manager.get(providerSessionId);
        yield* TestClock.adjust("30 minutes");
        if (live) {
          assert.isTrue(yield* manager.isLive(providerSessionId));
          assert.isEmpty(warnings);
          live = false;
          yield* TestClock.adjust("1 hour");
        }
        if (scenario === "unresponsive") yield* TestClock.adjust("5 seconds");
        assert.isFalse(yield* manager.isLive(providerSessionId));
        assert.equal((yield* Ref.get(state)).closeCount, 1);
        assert.equal(probes, scenario === "live job" ? 2 : 1);
        assert.lengthOf(warnings, 1);
        assert.equal(warnings[0]?.[0], "orchestration-v2.driver-session.silent-jobs-released");
        assert.include(warnings[0]?.[1], {
          providerSessionId,
          jobCount: 2,
          oldestJobAgeMs:
            (scenario === "recurring" ? 47 : scenario === "live job" ? 25 : 24) * hour,
        });
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: hour,
            memoryPressureCheckIntervalMs: 48 * hour,
            hasPendingBackgroundWork: Effect.succeed(true),
            backgroundJobs: Effect.succeed([{ startedAtMs: hour }, { startedAtMs: 0 }]),
            hasLiveBackgroundProcess: Effect.suspend(() => {
              probes++;
              return scenario === "unresponsive" ? Effect.never : Effect.succeed(live);
            }),
            scopeUnit: "t3code-codex-1.scope",
          }).pipe(Layer.provideMerge(captureIdleWarnings(warnings))),
        ),
        // The chat is told that these jobs stopped.
        Effect.provideService(AgentScope, {
          ...AgentScope.defaultValue(),
          handOver: () => Effect.die("Unexpected hand-over"),
        }),
      );
    }),
);

it.effect("ProviderSessionManagerV2 keeps process-bound work past the idle cap", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const pendingWork = yield* Ref.make(true);
    const effect = Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const now = yield* DateTime.now;
      const threadId = yield* idAllocator.allocate.thread({
        fixtureName: "provider-session-manager-idle-pin",
        projectId: yield* idAllocator.allocate.project({
          fixtureName: "provider-session-manager-idle-pin",
        }),
      });
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });

      yield* eventSink.write({
        events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
      });
      yield* manager.open({
        threadId,
        providerSessionId,
        modelSelection,
        runtimePolicy,
      });

      yield* TestClock.adjust("3 seconds");
      yield* Effect.yieldNow;
      assert.isTrue(Option.isSome(yield* manager.get(providerSessionId)));
      assert.equal((yield* Ref.get(state)).closeCount, 0);

      yield* Ref.set(pendingWork, false);
      yield* TestClock.adjust("1 second");
      yield* Effect.yieldNow;
      assert.isTrue(Option.isNone(yield* manager.get(providerSessionId)));
      assert.equal((yield* Ref.get(state)).closeCount, 1);
    });

    yield* effect.pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 1000,
          maxIdlePinMs: 1000,
          backgroundTasksEndWithProcess: true,
          hasPendingBackgroundWork: Ref.get(pendingWork),
        }),
      ),
    );
  }),
);

it.effect("ProviderSessionManagerV2 releases pinned idle sessions once the pin cap expires", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const effect = Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const now = yield* DateTime.now;
      const threadId = yield* idAllocator.allocate.thread({
        fixtureName: "provider-session-manager-pin-cap",
        projectId: yield* idAllocator.allocate.project({
          fixtureName: "provider-session-manager-pin-cap",
        }),
      });
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });

      yield* eventSink.write({
        events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
      });
      yield* manager.open({
        threadId,
        providerSessionId,
        modelSelection,
        runtimePolicy,
      });

      yield* TestClock.adjust("3 seconds");
      yield* Effect.yieldNow;
      assert.isTrue(Option.isSome(yield* manager.get(providerSessionId)));

      yield* TestClock.adjust("1 second");
      yield* Effect.yieldNow;
      assert.isTrue(Option.isNone(yield* manager.get(providerSessionId)));
      assert.equal((yield* Ref.get(state)).closeCount, 1);
    });

    yield* effect.pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 1000,
          maxIdlePinMs: 3000,
          backgroundTasksEndWithProcess: false,
          hasPendingBackgroundWork: Effect.succeed(true),
        }),
      ),
    );
  }),
);

it.effect("ProviderSessionManagerV2 keeps pinned work that reports progress", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const effect = Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const now = yield* DateTime.now;
      const threadId = yield* idAllocator.allocate.thread({
        fixtureName: "provider-session-manager-pin-progress",
        projectId: yield* idAllocator.allocate.project({
          fixtureName: "provider-session-manager-pin-progress",
        }),
      });
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });
      yield* eventSink.write({
        events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
      });
      const runtime = yield* manager.open({
        threadId,
        providerSessionId,
        modelSelection,
        runtimePolicy,
      });
      const adapterQueue = (yield* Ref.get(state)).eventQueues.get(String(providerSessionId));
      assert.isDefined(adapterQueue);
      const step = (duration: Parameters<typeof TestClock.adjust>[0]) =>
        Effect.gen(function* () {
          yield* TestClock.adjust(duration);
          for (let i = 0; i < 20; i += 1) yield* Effect.yieldNow;
        });

      // A long workflow keeps reporting progress well past the pin cap.
      for (let tick = 0; tick < 12; tick += 1) {
        yield* step("1500 millis");
        yield* Queue.offer(adapterQueue!, {
          type: "provider_session.updated",
          driver: CODEX_DRIVER,
          providerSession: runtime.providerSession,
        });
        for (let i = 0; i < 20; i += 1) yield* Effect.yieldNow;
      }
      assert.equal((yield* Ref.get(state)).closeCount, 0);

      // Work that goes silent past the cap is still stopped.
      for (let tick = 0; tick < 6; tick += 1) {
        yield* step("1 second");
      }
      assert.equal((yield* Ref.get(state)).closeCount, 1);
    });

    yield* effect.pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 1000,
          maxIdlePinMs: 3000,
          backgroundTasksEndWithProcess: false,
          hasPendingBackgroundWork: Effect.succeed(true),
        }),
      ),
    );
  }),
);

it.effect(
  "ProviderSessionManagerV2 does not idle-release a session that turns busy during the pending-work check",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const firstCheck = yield* Ref.make(true);
      const checkEntered = yield* Deferred.make<void>();
      const checkGate = yield* Deferred.make<void>();
      const effect = Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const now = yield* DateTime.now;
        const projectId = yield* idAllocator.allocate.project({
          fixtureName: "provider-session-manager-busy-during-check",
        });
        const threadId = yield* idAllocator.allocate.thread({
          fixtureName: "provider-session-manager-busy-during-check",
          projectId,
        });
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });
        const providerThread = makeProviderThread({
          idAllocator,
          threadId,
          providerSessionId,
          now,
        });
        const runId = idAllocator.derive.run({ threadId, ordinal: 1 });
        const attemptId = idAllocator.derive.runAttempt({ runId, attemptOrdinal: 1 });
        const rootNodeId = idAllocator.derive.rootNode({ runId });
        const providerTurnId = idAllocator.derive.providerTurn({
          driver: CODEX_DRIVER,
          nativeTurnId: "native-turn-busy-during-check",
        });

        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });
        const runtime = yield* manager.open({
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        yield* runtime.events.pipe(Stream.runDrain, Effect.forkScoped);
        const appThread = (yield* projectionStore.getThreadProjection(threadId)).thread;

        yield* TestClock.adjust("1 second");
        yield* Deferred.await(checkEntered);

        // The release fiber is parked inside the pending-work check, so the
        // idle decision it already made is stale once this turn marks the
        // session busy.
        const turnFiber = yield* runtime
          .startTurn({
            appThread,
            threadId,
            runId,
            runOrdinal: 1,
            providerTurnOrdinal: 1,
            attemptId,
            rootNodeId,
            providerThread,
            message: {
              createdBy: "user",
              creationSource: "web",
              messageId: yield* idAllocator.allocate.message({ threadId, ordinal: 1 }),
              text: "hello",
              attachments: [],
            },
            modelSelection,
            runtimePolicy,
          })
          .pipe(Effect.forkDetach);
        for (let i = 0; i < 10; i += 1) {
          yield* Effect.yieldNow;
        }
        yield* Deferred.succeed(checkGate, undefined);
        yield* Fiber.join(turnFiber);
        yield* Effect.yieldNow;

        assert.isTrue(Option.isSome(yield* manager.get(providerSessionId)));
        assert.equal((yield* Ref.get(state)).closeCount, 0);

        const queue = (yield* Ref.get(state)).eventQueues.get(String(providerSessionId));
        assert.isDefined(queue);
        yield* Queue.offer(queue!, {
          type: "turn.terminal",
          driver: CODEX_DRIVER,
          providerThreadId: providerThread.id,
          providerTurnId,
          runOrdinal: 1,
          status: "completed",
          failure: null,
          threadDisposition: "reusable",
        });
        yield* TestClock.adjust("1 second");
        yield* Effect.yieldNow;
        assert.isTrue(Option.isNone(yield* manager.get(providerSessionId)));
        assert.equal((yield* Ref.get(state)).closeCount, 1);
      });

      yield* effect.pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 1000,
            // Uninterruptible so the markBusy-triggered interrupt cannot land
            // inside the check, mirroring an adapter that masks interruption
            // while inspecting its own state.
            hasPendingBackgroundWork: Effect.uninterruptible(
              Effect.gen(function* () {
                if (yield* Ref.getAndSet(firstCheck, false)) {
                  yield* Deferred.succeed(checkEntered, undefined);
                  yield* Deferred.await(checkGate);
                }
                return false;
              }),
            ),
          }),
        ),
      );
    }),
);

it.effect("ProviderSessionManagerV2 does not apply a stale idle pin to a replacement session", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const firstCheck = yield* Ref.make(true);
    const checkEntered = yield* Deferred.make<void>();
    const checkGate = yield* Deferred.make<void>();
    const effect = Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const now = yield* DateTime.now;
      const threadId = yield* idAllocator.allocate.thread({
        fixtureName: "provider-session-manager-stale-pin",
        projectId: yield* idAllocator.allocate.project({
          fixtureName: "provider-session-manager-stale-pin",
        }),
      });
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });

      yield* eventSink.write({
        events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
      });
      yield* manager.open({
        threadId,
        providerSessionId,
        modelSelection,
        runtimePolicy,
      });

      // Park the first idle fiber inside an uninterruptible pending-work probe.
      yield* TestClock.adjust("1 second");
      yield* Deferred.await(checkEntered);

      // close removes the map entry first, then waits to interrupt the idle
      // fiber (still uninterruptible). That window lets a replacement open
      // under the same providerSessionId before the stale probe finishes.
      const closeFiber = yield* manager.close(providerSessionId).pipe(Effect.forkDetach);
      for (let i = 0; i < 20; i += 1) {
        yield* Effect.yieldNow;
      }
      yield* manager.open({
        threadId,
        providerSessionId,
        modelSelection,
        runtimePolicy,
      });
      assert.equal((yield* Ref.get(state)).openCount, 2);

      // Stale probe reports pending work against the old runtime; the pin
      // stamp must no-op on the replacement (runtime / generation mismatch).
      yield* Deferred.succeed(checkGate, undefined);
      yield* Fiber.join(closeFiber);
      for (let i = 0; i < 10; i += 1) {
        yield* Effect.yieldNow;
      }

      assert.isTrue(Option.isSome(yield* manager.get(providerSessionId)));
      assert.equal((yield* Ref.get(state)).closeCount, 1);

      // Replacement has no pending background work. After one idle window it
      // must release. A stale pin stamp would have deferred release until
      // maxIdlePinMs.
      yield* TestClock.adjust("1 second");
      yield* Effect.yieldNow;
      assert.isTrue(Option.isNone(yield* manager.get(providerSessionId)));
      assert.equal((yield* Ref.get(state)).closeCount, 2);
    });

    yield* effect.pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 1000,
          maxIdlePinMs: 60_000,
          hasPendingBackgroundWork: Effect.uninterruptible(
            Effect.gen(function* () {
              if (yield* Ref.getAndSet(firstCheck, false)) {
                yield* Deferred.succeed(checkEntered, undefined);
                yield* Deferred.await(checkGate);
                return true;
              }
              return false;
            }),
          ),
        }),
      ),
    );
  }),
);

it.effect(
  "ProviderSessionManagerV2 keeps active sessions alive until the provider turn terminates",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const effect = Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const now = yield* DateTime.now;
        const projectId = yield* idAllocator.allocate.project({
          fixtureName: "provider-session-manager-active",
        });
        const threadId = yield* idAllocator.allocate.thread({
          fixtureName: "provider-session-manager-active",
          projectId,
        });
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });
        const providerThread = makeProviderThread({
          idAllocator,
          threadId,
          providerSessionId,
          now,
        });
        const runId = idAllocator.derive.run({ threadId, ordinal: 1 });
        const attemptId = idAllocator.derive.runAttempt({ runId, attemptOrdinal: 1 });
        const rootNodeId = idAllocator.derive.rootNode({ runId });
        const providerTurnId = idAllocator.derive.providerTurn({
          driver: CODEX_DRIVER,
          nativeTurnId: "native-turn",
        });

        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });
        const runtime = yield* manager.open({
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        yield* runtime.events.pipe(Stream.runDrain, Effect.forkScoped);
        const appThread = (yield* projectionStore.getThreadProjection(threadId)).thread;
        yield* runtime.startTurn({
          appThread,
          threadId,
          runId,
          runOrdinal: 1,
          providerTurnOrdinal: 1,
          attemptId,
          rootNodeId,
          providerThread,
          message: {
            createdBy: "user",
            creationSource: "web",
            messageId: yield* idAllocator.allocate.message({ threadId, ordinal: 1 }),
            text: "hello",
            attachments: [],
          },
          modelSelection,
          runtimePolicy,
        });

        yield* TestClock.adjust("2 seconds");
        yield* Effect.yieldNow;
        assert.equal((yield* Ref.get(state)).closeCount, 0);

        const queue = (yield* Ref.get(state)).eventQueues.get(String(providerSessionId));
        assert.isDefined(queue);
        yield* Queue.offer(queue!, {
          type: "turn.terminal",
          driver: CODEX_DRIVER,
          providerThreadId: providerThread.id,
          providerTurnId,
          runOrdinal: 1,
          status: "completed",
          failure: null,
          threadDisposition: "reusable",
        });
        yield* TestClock.adjust("1 second");
        yield* Effect.yieldNow;

        const liveSession = yield* manager.get(providerSessionId);
        const projection = yield* projectionStore.getThreadProjection(threadId);
        assert.isTrue(Option.isNone(liveSession));
        assert.equal((yield* Ref.get(state)).closeCount, 1);
        assert.equal(projection.providerSessions.at(-1)?.status, "stopped");
      });

      yield* effect.pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 1000 })));
    }),
);

it.effect("ProviderSessionManagerV2 uses the same release path for runtime failures", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const effect = Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const projectId = yield* idAllocator.allocate.project({
        fixtureName: "provider-session-manager-runtime-error",
      });
      const threadId = yield* idAllocator.allocate.thread({
        fixtureName: "provider-session-manager-runtime-error",
        projectId,
      });
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });

      yield* eventSink.write({
        events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
      });
      yield* manager.open({
        threadId,
        providerSessionId,
        modelSelection,
        runtimePolicy,
      });
      yield* manager.release({
        providerSessionId,
        reason: "runtime_error",
        detail: "process exited",
      });

      const liveSession = yield* manager.get(providerSessionId);
      const runtimeState = yield* Ref.get(state);
      const projection = yield* projectionStore.getThreadProjection(threadId);

      assert.isTrue(Option.isNone(liveSession));
      assert.equal(runtimeState.closeCount, 1);
      assert.equal(projection.providerSessions.at(-1)?.status, "error");
      assert.equal(projection.providerSessions.at(-1)?.lastError, "process exited");
    });

    yield* effect.pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 1000 })));
  }),
);

it.effect.each([
  { told: "nothing", failEventStream: true },
  { told: "why", failEventStream: "Muse was killed by signal SIGKILL." },
  { told: "nothing, between turns", failEventStream: false },
])(
  "releases a session whose event stream fails after its adapter told $told",
  ({ failEventStream }) =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const effect = Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const now = yield* DateTime.now;
        const projectId = yield* idAllocator.allocate.project({
          fixtureName: "provider-session-manager-stream-error",
        });
        const threadId = yield* idAllocator.allocate.thread({
          fixtureName: "provider-session-manager-stream-error",
          projectId,
        });
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });

        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });
        const runtime = yield* manager.open({
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        yield* runtime.events.pipe(Stream.runDrain, Effect.ignore, Effect.forkScoped);
        yield* eventSink
          .stream({ threadId, afterSequence: 0, eventType: "provider-session.updated" })
          .pipe(
            Stream.filter(
              ({ event }) =>
                event.type === "provider-session.updated" && event.payload.status === "error",
            ),
            // The adapter's own word comes first, then the release.
            Stream.take(typeof failEventStream === "string" ? 2 : 1),
            Stream.runDrain,
          );

        const liveSession = yield* manager.get(providerSessionId);
        const runtimeState = yield* Ref.get(state);
        const projection = yield* projectionStore.getThreadProjection(threadId);

        assert.isTrue(Option.isNone(liveSession));
        assert.equal(runtimeState.closeCount, 1);
        const released = projection.providerSessions.at(-1);
        assert.equal(released?.status, "error");
        if (typeof failEventStream === "string")
          // The turn ended with the same words, so the chat shows one failure.
          return assert.equal(released?.lastError, failEventStream);
        // No turn ran, so the chat must not hear that one was cut.
        if (!failEventStream) {
          assert.include(released?.lastError ?? "", "connection to the agent ended");
          return assert.notInclude(released?.lastError ?? "", "turn");
        }
        assert.include(released?.lastError ?? "", "stopped unexpectedly with code 19");
        assert.include(released?.lastError ?? "", "Try again to go on");
        assert.notInclude(released?.lastError ?? "", "PRIVATE_OUTPUT");
        assert.notInclude(released?.lastError ?? "", "hidden process details");
        assert.notInclude(released?.lastError ?? "", String(providerSessionId));
        assert.notInclude(released?.lastError ?? "", "\n    at ");
      });

      yield* effect.pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 1000,
            failEventStream,
            endEventStream: !failEventStream,
          }),
        ),
      );
    }),
);

it.effect(
  "ProviderSessionManagerV2 cancels a pending approval when a detach releases its session",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const effect = Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const now = yield* DateTime.now;
        const projectId = yield* idAllocator.allocate.project({
          fixtureName: "provider-session-manager-detach-request",
        });
        const threadId = yield* idAllocator.allocate.thread({
          fixtureName: "provider-session-manager-detach-request",
          projectId,
        });
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });
        const providerThread = makeProviderThread({
          idAllocator,
          threadId,
          providerSessionId,
          now,
        });

        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });
        const pendingRequest = yield* makePendingRuntimeRequestEvents({
          idAllocator,
          threadId,
          providerSessionId,
          providerThread,
          now,
        });
        yield* eventSink.write({ events: pendingRequest.events });
        yield* manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });

        yield* manager.detach({ providerSessionId, threadId, detail: "Workspace changed." });

        assert.isTrue(Option.isNone(yield* manager.get(providerSessionId)));
        const projection = yield* projectionStore.getThreadProjection(threadId);
        const request = projection.runtimeRequests.at(-1);
        assert.equal(request?.status, "cancelled");
        assert.equal(request?.responseCapability.type, "not_resumable");
      });

      yield* effect.pipe(
        Effect.provide(
          layerTest({ state, idleTimeoutMs: 60_000, capabilities: ExclusiveCapabilities }),
        ),
      );
    }),
);

it.effect("ProviderSessionManagerV2 marks pending runtime requests non-live on release", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const effect = Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const projectId = yield* idAllocator.allocate.project({
        fixtureName: "provider-session-manager-request-expire",
      });
      const threadId = yield* idAllocator.allocate.thread({
        fixtureName: "provider-session-manager-request-expire",
        projectId,
      });
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });
      const providerThread = makeProviderThread({
        idAllocator,
        threadId,
        providerSessionId,
        now,
      });

      yield* eventSink.write({
        events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
      });
      const pendingRequest = yield* makePendingRuntimeRequestEvents({
        idAllocator,
        threadId,
        providerSessionId,
        providerThread,
        now,
      });
      yield* eventSink.write({ events: pendingRequest.events });
      yield* manager.open({
        threadId,
        providerSessionId,
        modelSelection,
        runtimePolicy,
      });
      yield* manager.release({
        providerSessionId,
        reason: "runtime_error",
        detail: "process exited",
      });

      const projection = yield* projectionStore.getThreadProjection(threadId);
      const request = projection.runtimeRequests.at(-1);
      const requestNode = projection.nodes.find((node) => node.id === request?.nodeId);
      const requestTurnItem = projection.turnItems.find(
        (item) => item.type === "approval_request" && item.requestId === request?.id,
      );

      assert.equal(request?.status, "expired");
      assert.equal(request?.responseCapability.type, "not_resumable");
      assert.equal(requestNode?.status, "failed");
      assert.equal(requestTurnItem?.status, "failed");
    });

    yield* effect.pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 1000 })));
  }),
);
it.effect("ProviderSessionManagerV2 retries release records that failed to persist", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const flaky: FlakyReleaseWrites = {
      failing: yield* Ref.make<"none" | "session" | "session-and-requests">("session"),
      failures: yield* Queue.unbounded<void>(),
    };
    const effect = Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread-provider-session-manager-release-retry");
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });
      const providerThread = makeProviderThread({ idAllocator, threadId, providerSessionId, now });
      yield* eventSink.write({
        events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
      });
      const pendingRequest = yield* makePendingRuntimeRequestEvents({
        idAllocator,
        threadId,
        providerSessionId,
        providerThread,
        now,
      });
      yield* eventSink.write({ events: pendingRequest.events });
      yield* manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });

      assert.isTrue(Exit.isFailure(yield* Effect.exit(manager.close(providerSessionId))));
      yield* Queue.take(flaky.failures);
      // The failed session write does not keep the approval answerable.
      const afterClose = yield* projectionStore.getThreadProjection(threadId);
      assert.equal(afterClose.runtimeRequests.at(-1)?.responseCapability.type, "not_resumable");
      assert.equal(afterClose.providerSessions.at(-1)?.status, "ready");

      // The first retry fails as well, and the retries continue.
      yield* TestClock.adjust("1 second");
      yield* Queue.take(flaky.failures);
      yield* Ref.set(flaky.failing, "none");
      const stopped = yield* eventSink
        .stream({
          threadId,
          afterSequence: yield* eventSink.latestSequence({ threadId }),
          eventType: "provider-session.updated",
        })
        .pipe(Stream.runHead, Effect.forkScoped);
      yield* TestClock.adjust("1 second");
      yield* Fiber.join(stopped);

      const afterRetry = yield* projectionStore.getThreadProjection(threadId);
      assert.equal(afterRetry.providerSessions.at(-1)?.status, "stopped");
    });

    yield* effect.pipe(
      Effect.provide(layerTest({ state, idleTimeoutMs: 60_000, flakyReleaseWrites: flaky })),
    );
  }),
);

it.effect(
  "ProviderSessionManagerV2 a release status write in flight does not overwrite a replacement",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const pause = { paused: yield* Deferred.make<void>(), resume: yield* Deferred.make<void>() };
      const effect = Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const threadId = ThreadId.make("thread-provider-session-manager-release-write-in-flight");
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });
        const now = yield* DateTime.now;
        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });
        const open = manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });
        const latestStatus = projectionStore
          .getThreadProjection(threadId)
          .pipe(Effect.map((projection) => projection.providerSessions.at(-1)?.status));
        yield* open;

        // The old release has decided to write, and its stopped record is still persisting...
        const closing = yield* manager.close(providerSessionId).pipe(Effect.forkChild);
        yield* Deferred.await(pause.paused);
        assert.isFalse(yield* manager.isLive(providerSessionId));

        // ...when the same id reopens and records ready.
        yield* open;
        assert.isTrue(yield* manager.isLive(providerSessionId));
        assert.equal(yield* latestStatus, "ready");

        yield* Deferred.succeed(pause.resume, undefined);
        yield* Fiber.join(closing);

        assert.equal((yield* Ref.get(state)).openCount, 2);
        assert.isTrue(yield* manager.isLive(providerSessionId));
        assert.equal(yield* latestStatus, "ready");
      });

      yield* effect.pipe(
        Effect.provide(layerTest({ state, idleTimeoutMs: 60_000, pauseReleaseStatusWrite: pause })),
      );
    }),
);

it.effect(
  "ProviderSessionManagerV2 a late release keeps the status of a replacement that already ended",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const scopeCloseReached = yield* Deferred.make<void>();
      const scopeCloseGate = yield* Deferred.make<void>();
      const effect = Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const threadId = ThreadId.make("thread-provider-session-manager-release-after-replacement");
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });
        const now = yield* DateTime.now;
        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });
        const latestStatus = projectionStore
          .getThreadProjection(threadId)
          .pipe(Effect.map((projection) => projection.providerSessions.at(-1)?.status));
        yield* manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });

        // The old runtime is still shutting down after it left the live map...
        const closing = yield* manager.close(providerSessionId).pipe(Effect.forkChild);
        yield* Deferred.await(scopeCloseReached);

        // ...while a replacement opens and fails, leaving the live map empty again.
        yield* manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });
        const failing = yield* manager
          .release({ providerSessionId, reason: "runtime_error", detail: "replacement failed" })
          .pipe(Effect.forkChild({ startImmediately: true }));
        while ((yield* latestStatus) !== "error") yield* Effect.yieldNow;
        assert.isFalse(yield* manager.isLive(providerSessionId));
        // It also waits for the old one.
        assert.isUndefined(failing.pollUnsafe());

        yield* Deferred.succeed(scopeCloseGate, undefined);
        yield* Fiber.join(closing);
        yield* Fiber.join(failing);

        assert.equal((yield* Ref.get(state)).openCount, 2);
        assert.equal(yield* latestStatus, "error");
      });

      yield* effect.pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 60_000,
            hangFirstSessionScopeClose: true,
            scopeCloseReached,
            scopeCloseGate,
          }),
        ),
      );
    }),
);

it.effect("ProviderSessionManagerV2 release retries leave a replacement session alone", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const flaky: FlakyReleaseWrites = {
      failing: yield* Ref.make<"none" | "session" | "session-and-requests">("none"),
      failures: yield* Queue.unbounded<void>(),
    };
    const effect = Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = ThreadId.make("thread-provider-session-manager-release-replacement");
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });
      const writePendingRequest = Effect.gen(function* () {
        const now = yield* DateTime.now;
        const request = yield* makePendingRuntimeRequestEvents({
          idAllocator,
          threadId,
          providerSessionId,
          providerThread: makeProviderThread({ idAllocator, threadId, providerSessionId, now }),
          now,
        });
        yield* eventSink.write({ events: request.events });
        return request.requestId;
      });
      yield* eventSink.write({
        events: [
          yield* makeThreadCreatedEvent({ idAllocator, threadId, now: yield* DateTime.now }),
        ],
      });
      const oldRequestId = yield* writePendingRequest;
      yield* manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });
      yield* Ref.set(flaky.failing, "session-and-requests");
      assert.isTrue(Exit.isFailure(yield* Effect.exit(manager.close(providerSessionId))));
      yield* Queue.take(flaky.failures);
      yield* Queue.take(flaky.failures);
      yield* Ref.set(flaky.failing, "none");

      // A replacement opens with the same id before the retry runs.
      yield* TestClock.adjust("500 millis");
      yield* manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });
      const newRequestId = yield* writePendingRequest;
      const replacementStatus = (yield* projectionStore.getThreadProjection(
        threadId,
      )).providerSessions.at(-1)?.status;
      const settled = yield* eventSink
        .stream({
          threadId,
          afterSequence: yield* eventSink.latestSequence({ threadId }),
          eventType: "runtime-request.updated",
        })
        .pipe(Stream.runHead, Effect.forkScoped);
      yield* TestClock.adjust("500 millis");
      yield* Fiber.join(settled);

      const projection = yield* projectionStore.getThreadProjection(threadId);
      const request = (id: typeof oldRequestId) =>
        projection.runtimeRequests.find((candidate) => candidate.id === id);
      assert.equal(request(oldRequestId)?.responseCapability.type, "not_resumable");
      assert.equal(request(newRequestId)?.responseCapability.type, "live");
      assert.equal(projection.providerSessions.at(-1)?.status, replacementStatus);
    });

    yield* effect.pipe(
      Effect.provide(layerTest({ state, idleTimeoutMs: 60_000, flakyReleaseWrites: flaky })),
    );
  }),
);

it.effect("ProviderSessionManagerV2 keeps each failed release's cleanup", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const flaky: FlakyReleaseWrites = {
      failing: yield* Ref.make<"none" | "session" | "session-and-requests">("none"),
      failures: yield* Queue.unbounded<void>(),
    };
    const effect = Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const firstThreadId = ThreadId.make("thread-provider-session-manager-release-each-a");
      const secondThreadId = ThreadId.make("thread-provider-session-manager-release-each-b");
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId: firstThreadId,
      });
      yield* eventSink.write({
        events: [
          yield* makeThreadCreatedEvent({ idAllocator, threadId: firstThreadId, now }),
          yield* makeThreadCreatedEvent({ idAllocator, threadId: secondThreadId, now }),
        ],
      });
      const secondThreadRequest = yield* makePendingRuntimeRequestEvents({
        idAllocator,
        threadId: secondThreadId,
        providerSessionId,
        providerThread: makeProviderThread({
          idAllocator,
          threadId: secondThreadId,
          providerSessionId,
          now,
        }),
        now,
      });
      yield* eventSink.write({ events: secondThreadRequest.events });
      const failRelease = (failedWrites: number) =>
        Effect.gen(function* () {
          yield* Ref.set(flaky.failing, "session-and-requests");
          assert.isTrue(Exit.isFailure(yield* Effect.exit(manager.close(providerSessionId))));
          yield* Effect.repeat(Queue.take(flaky.failures), { times: failedWrites - 1 });
          yield* Ref.set(flaky.failing, "none");
        });

      // The first session serves both threads. Its replacement serves one.
      yield* manager.open({
        threadId: firstThreadId,
        providerSessionId,
        modelSelection,
        runtimePolicy,
      });
      yield* manager.open({
        threadId: secondThreadId,
        providerSessionId,
        modelSelection,
        runtimePolicy,
      });
      // Both the session write and the second thread's request write fail.
      yield* failRelease(2);
      yield* TestClock.adjust("500 millis");
      yield* manager.open({
        threadId: firstThreadId,
        providerSessionId,
        modelSelection,
        runtimePolicy,
      });
      // Only the session write fails: the first thread has no requests.
      yield* failRelease(1);

      const settled = yield* eventSink
        .stream({
          threadId: secondThreadId,
          afterSequence: yield* eventSink.latestSequence({ threadId: secondThreadId }),
          eventType: "runtime-request.updated",
        })
        .pipe(Stream.runHead, Effect.forkScoped);
      yield* TestClock.adjust("500 millis");
      yield* Fiber.join(settled);

      const projection = yield* projectionStore.getThreadProjection(secondThreadId);
      assert.equal(projection.runtimeRequests.at(-1)?.responseCapability.type, "not_resumable");
    });

    yield* effect.pipe(
      Effect.provide(layerTest({ state, idleTimeoutMs: 60_000, flakyReleaseWrites: flaky })),
    );
  }),
);

it.effect("ProviderSessionManagerV2 settles a request the event pump persists during release", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const flaky: FlakyReleaseWrites = {
      failing: yield* Ref.make<"none" | "session" | "session-and-requests">("none"),
      failures: yield* Queue.unbounded<void>(),
      pauseRequestWrites: {
        paused: yield* Deferred.make<void>(),
        resume: yield* Deferred.make<void>(),
      },
    };
    const pause = flaky.pauseRequestWrites!;
    const effect = Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread-provider-session-manager-release-pump");
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });
      yield* eventSink.write({
        events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
      });
      yield* manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });
      // The runtime creates the request a moment after the release starts.
      const createdAt = DateTime.add(now, { seconds: 1 });
      const pendingRequest = yield* makePendingRuntimeRequestEvents({
        idAllocator,
        threadId,
        providerSessionId,
        providerThread: makeProviderThread({
          idAllocator,
          threadId,
          providerSessionId,
          now: createdAt,
        }),
        now: createdAt,
      });
      const adapterEvents = (yield* Ref.get(state)).eventQueues.get(String(providerSessionId));
      assert.isDefined(adapterEvents);
      yield* Queue.offerAll(adapterEvents!, pendingRequest.providerEvents);
      // The event pump holds the request permit while it persists the request.
      yield* Deferred.await(pause.paused);
      const closed = yield* manager
        .close(providerSessionId)
        .pipe(Effect.forkScoped({ startImmediately: true }));
      yield* TestClock.adjust("1 second");
      yield* Deferred.succeed(pause.resume, undefined);
      yield* Fiber.join(closed);

      const projection = yield* projectionStore.getThreadProjection(threadId);
      const request = projection.runtimeRequests.find(
        (candidate) => candidate.id === pendingRequest.requestId,
      );
      assert.equal(request?.responseCapability.type, "not_resumable");
    });

    yield* effect.pipe(
      Effect.provide(layerTest({ state, idleTimeoutMs: 60_000, flakyReleaseWrites: flaky })),
    );
  }),
);

it.effect("ProviderSessionManagerV2 terminalizes a pending input transcript item on release", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const effect = Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const projectId = yield* idAllocator.allocate.project({
        fixtureName: "provider-session-manager-request-expire",
      });
      const threadId = yield* idAllocator.allocate.thread({
        fixtureName: "provider-session-manager-request-expire",
        projectId,
      });
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });
      const providerThread = makeProviderThread({
        idAllocator,
        threadId,
        providerSessionId,
        now,
      });

      yield* eventSink.write({
        events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
      });
      const pendingRequest = yield* makePendingRuntimeRequestEvents({
        idAllocator,
        threadId,
        providerSessionId,
        providerThread,
        now,
      });
      yield* eventSink.write({
        events: pendingRequest.events.map((event) =>
          event.type === "turn-item.updated"
            ? { ...event, payload: { ...event.payload, type: "user_input_request", questions: [] } }
            : event,
        ),
      });
      yield* manager.open({
        threadId,
        providerSessionId,
        modelSelection,
        runtimePolicy,
      });
      yield* manager.release({
        providerSessionId,
        reason: "runtime_error",
        detail: "process exited",
      });

      const projection = yield* projectionStore.getThreadProjection(threadId);
      const request = projection.runtimeRequests.at(-1);
      const requestNode = projection.nodes.find((node) => node.id === request?.nodeId);
      const requestTurnItem = projection.turnItems.find(
        (item) => item.type === "user_input_request" && item.requestId === request?.id,
      );

      assert.equal(request?.status, "expired");
      assert.equal(request?.responseCapability.type, "not_resumable");
      assert.equal(requestNode?.status, "failed");
      assert.equal(requestTurnItem?.status, "failed");
    });

    yield* effect.pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 1000 })));
  }),
);

it.effect("ProviderSessionManagerV2 persists session-scoped runtime requests without a run", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const effect = Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const projectId = yield* idAllocator.allocate.project({
        fixtureName: "provider-session-manager-session-request",
      });
      const threadId = yield* idAllocator.allocate.thread({
        fixtureName: "provider-session-manager-session-request",
        projectId,
      });
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });
      const providerThread = makeProviderThread({
        idAllocator,
        threadId,
        providerSessionId,
        now,
      });

      yield* eventSink.write({
        events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
      });
      yield* manager.open({
        threadId,
        providerSessionId,
        modelSelection,
        runtimePolicy,
      });
      const pendingRequest = yield* makePendingRuntimeRequestEvents({
        idAllocator,
        threadId,
        providerSessionId,
        providerThread,
        now,
      });
      const afterSequence = yield* eventSink.latestSequence({ threadId });
      const persistedFiber = yield* eventSink.stream({ threadId, afterSequence }).pipe(
        Stream.filter(
          (stored) =>
            stored.event.type === "runtime-request.updated" ||
            stored.event.type === "node.updated" ||
            stored.event.type === "turn-item.updated",
        ),
        Stream.take(3),
        Stream.runCollect,
        Effect.forkScoped,
      );
      const adapterEvents = (yield* Ref.get(state)).eventQueues.get(String(providerSessionId));
      assert.isDefined(adapterEvents);
      yield* Queue.offerAll(adapterEvents!, pendingRequest.providerEvents);
      const persisted = Array.from(yield* Fiber.join(persistedFiber));

      assert.sameMembers(
        persisted.map((stored) => stored.event.type),
        ["runtime-request.updated", "node.updated", "turn-item.updated"],
      );
      const projection = yield* projectionStore.getThreadProjection(threadId);
      const request = projection.runtimeRequests.find(
        (candidate) => candidate.id === pendingRequest.requestId,
      );
      const node = projection.nodes.find((candidate) => candidate.id === pendingRequest.nodeId);
      const turnItem = projection.turnItems.find(
        (candidate) =>
          candidate.type === "approval_request" && candidate.requestId === pendingRequest.requestId,
      );
      assert.equal(request?.status, "pending");
      assert.equal(request?.providerTurnId, null);
      assert.equal(node?.runId, null);
      assert.equal(node?.status, "waiting");
      assert.equal(turnItem?.runId, null);
      assert.equal(turnItem?.status, "waiting");
    });

    yield* effect.pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 1000 })));
  }),
);

it.effect(
  "ProviderSessionManagerV2 preserves item identity during eager native session activation",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const effect = Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const now = yield* DateTime.now;
        const projectId = yield* idAllocator.allocate.project({
          fixtureName: "provider-session-manager-request-expire",
        });
        const threadId = yield* idAllocator.allocate.thread({
          fixtureName: "provider-session-manager-request-expire",
          projectId,
        });
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });
        const providerThread = makeProviderThread({
          idAllocator,
          threadId,
          providerSessionId,
          now,
        });

        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });
        yield* eventSink.write({
          events: (yield* makePendingRuntimeRequestEvents({
            idAllocator,
            threadId,
            providerSessionId,
            providerThread,
            now,
          })).events,
        });
        yield* manager.open({
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
          initialNativeThreadId: "native-import",
          initialProviderItemIdentityVersion: 2,
        });
        yield* manager.release({
          providerSessionId,
          reason: "runtime_error",
          detail: "process exited",
        });

        const projection = yield* projectionStore.getThreadProjection(threadId);
        const request = projection.runtimeRequests.at(-1);
        const requestNode = projection.nodes.find((node) => node.id === request?.nodeId);
        const requestTurnItem = projection.turnItems.find(
          (item) => item.type === "approval_request" && item.requestId === request?.id,
        );

        assert.equal(request?.status, "expired");
        assert.equal(request?.responseCapability.type, "not_resumable");
        assert.equal(requestNode?.status, "failed");
        assert.equal(requestTurnItem?.status, "failed");
      });

      yield* effect.pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 1000,
            beforeOpen: (input) =>
              Effect.sync(() => assert.equal(input.initialProviderItemIdentityVersion, 2)),
          }),
        ),
      );
    }),
);

it.effect(
  "ProviderSessionManagerV2 keeps a multi-thread session alive until all turns finish",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const effect = Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const now = yield* DateTime.now;
        const projectId = yield* idAllocator.allocate.project({
          fixtureName: "provider-session-manager-multi-thread-active",
        });
        const firstThreadId = yield* idAllocator.allocate.thread({
          fixtureName: "provider-session-manager-multi-thread-active-a",
          projectId,
        });
        const secondThreadId = yield* idAllocator.allocate.thread({
          fixtureName: "provider-session-manager-multi-thread-active-b",
          projectId,
        });
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId: firstThreadId,
        });
        // Each thread has its own native thread on the shared session.
        const firstProviderThread = makeProviderThread({
          idAllocator,
          threadId: firstThreadId,
          providerSessionId,
          now,
          nativeThreadId: "native-thread-a",
        });
        const secondProviderThread = makeProviderThread({
          idAllocator,
          threadId: secondThreadId,
          providerSessionId,
          now,
          nativeThreadId: "native-thread-b",
        });
        const firstRunId = idAllocator.derive.run({ threadId: firstThreadId, ordinal: 1 });
        const secondRunId = idAllocator.derive.run({ threadId: secondThreadId, ordinal: 1 });
        const firstProviderTurnId = idAllocator.derive.providerTurn({
          driver: CODEX_DRIVER,
          nativeTurnId: "native-turn-a",
        });
        const secondProviderTurnId = idAllocator.derive.providerTurn({
          driver: CODEX_DRIVER,
          nativeTurnId: "native-turn-b",
        });

        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({ idAllocator, threadId: firstThreadId, now }),
            yield* makeThreadCreatedEvent({ idAllocator, threadId: secondThreadId, now }),
          ],
        });
        const runtime = yield* manager.open({
          threadId: firstThreadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        yield* manager.open({
          threadId: secondThreadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        yield* runtime.events.pipe(Stream.runDrain, Effect.forkScoped);
        const firstAppThread = (yield* projectionStore.getThreadProjection(firstThreadId)).thread;
        const secondAppThread = (yield* projectionStore.getThreadProjection(secondThreadId)).thread;
        yield* runtime.startTurn({
          appThread: firstAppThread,
          threadId: firstThreadId,
          runId: firstRunId,
          runOrdinal: 1,
          providerTurnOrdinal: 1,
          attemptId: idAllocator.derive.runAttempt({ runId: firstRunId, attemptOrdinal: 1 }),
          rootNodeId: idAllocator.derive.rootNode({ runId: firstRunId }),
          providerThread: firstProviderThread,
          message: {
            createdBy: "user",
            creationSource: "web",
            messageId: yield* idAllocator.allocate.message({ threadId: firstThreadId, ordinal: 1 }),
            text: "first",
            attachments: [],
          },
          modelSelection,
          runtimePolicy,
        });
        yield* runtime.startTurn({
          appThread: secondAppThread,
          threadId: secondThreadId,
          runId: secondRunId,
          runOrdinal: 1,
          providerTurnOrdinal: 1,
          attemptId: idAllocator.derive.runAttempt({ runId: secondRunId, attemptOrdinal: 1 }),
          rootNodeId: idAllocator.derive.rootNode({ runId: secondRunId }),
          providerThread: secondProviderThread,
          message: {
            createdBy: "user",
            creationSource: "web",
            messageId: yield* idAllocator.allocate.message({
              threadId: secondThreadId,
              ordinal: 1,
            }),
            text: "second",
            attachments: [],
          },
          modelSelection,
          runtimePolicy,
        });

        const queue = (yield* Ref.get(state)).eventQueues.get(String(providerSessionId));
        assert.isDefined(queue);
        yield* Queue.offer(queue!, {
          type: "turn.terminal",
          driver: CODEX_DRIVER,
          providerThreadId: firstProviderThread.id,
          providerTurnId: firstProviderTurnId,
          runOrdinal: 1,
          status: "completed",
          failure: null,
          threadDisposition: "reusable",
        });
        yield* TestClock.adjust("2 seconds");
        yield* Effect.yieldNow;
        assert.equal((yield* Ref.get(state)).closeCount, 0);

        yield* Queue.offer(queue!, {
          type: "turn.terminal",
          driver: CODEX_DRIVER,
          providerThreadId: secondProviderThread.id,
          providerTurnId: secondProviderTurnId,
          runOrdinal: 1,
          status: "completed",
          failure: null,
          threadDisposition: "reusable",
        });
        yield* TestClock.adjust("1 second");
        yield* Effect.yieldNow;
        assert.equal((yield* Ref.get(state)).closeCount, 1);
      });

      yield* effect.pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 1000 })));
    }),
);

it.effect.each([
  { left: "a running turn the deletion cancelled", turnStatus: "running", work: false, stops: 1 },
  {
    left: "a finished turn with a command still running",
    turnStatus: "completed",
    work: true,
    stops: 1,
  },
  { left: "a finished turn with nothing running", turnStatus: "completed", work: false, stops: 0 },
] as const)(
  "ProviderSessionManagerV2 stops what a deleted thread left on a shared runtime: $left",
  ({ turnStatus, work, stops }) =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const effect = Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread-provider-session-manager-deleted");
        const providerSessionId = idAllocator.derive.providerSession({
          providerInstanceId: modelSelection.instanceId,
        });
        const created = yield* makeThreadCreatedEvent({ idAllocator, threadId, now });
        const providerThread = makeProviderThread({
          idAllocator,
          threadId,
          providerSessionId,
          now,
        });
        const runId = idAllocator.derive.run({ threadId, ordinal: 1 });
        const providerTurn = {
          id: idAllocator.derive.providerTurn({
            driver: CODEX_DRIVER,
            nativeTurnId: "native-turn-deleted",
          }),
          providerThreadId: providerThread.id,
          nodeId: idAllocator.derive.rootNode({ runId }),
          runAttemptId: null,
          nativeTurnRef: null,
          ordinal: 1,
          status: turnStatus,
          startedAt: now,
          completedAt: turnStatus === "running" ? null : now,
        };
        const turnEvent = (payload: OrchestrationV2ProviderTurn) =>
          idAllocator.allocate.event({ threadId }).pipe(
            Effect.map((id) => ({
              id,
              type: "provider-turn.updated" as const,
              threadId,
              runId,
              driver: CODEX_DRIVER,
              occurredAt: now,
              payload,
            })),
          );
        yield* eventSink.write({
          events: [
            created,
            {
              id: yield* idAllocator.allocate.event({ threadId }),
              type: "provider-thread.updated",
              threadId,
              driver: CODEX_DRIVER,
              occurredAt: now,
              payload: providerThread,
            },
            yield* turnEvent(providerTurn),
          ],
        });
        yield* manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });

        // What thread.delete commits before this detach runs.
        yield* eventSink.write({
          events: [
            {
              ...created,
              id: yield* idAllocator.allocate.event({ threadId }),
              type: "thread.deleted",
              payload: { ...created.payload, deletedAt: now },
            } as OrchestrationV2DomainEvent,
            ...(turnStatus === "running"
              ? [yield* turnEvent({ ...providerTurn, status: "cancelled", completedAt: now })]
              : []),
          ],
        });
        yield* manager.detach({ providerSessionId, threadId });

        assert.equal((yield* Ref.get(state)).interruptCount, stops);
      });

      yield* effect.pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 60 * 60_000,
            hasPendingBackgroundWorkForThread: Effect.succeed(work),
          }),
        ),
      );
    }),
);

it.effect(
  "ProviderSessionManagerV2 opens one shared runtime, broadcasts events, and detaches threads independently",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      let reusable = true;
      const effect = Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const now = yield* DateTime.now;
        const projectId = yield* idAllocator.allocate.project({
          fixtureName: "provider-session-manager-shared-runtime",
        });
        const firstThreadId = yield* idAllocator.allocate.thread({
          fixtureName: "provider-session-manager-shared-runtime-a",
          projectId,
        });
        const secondThreadId = yield* idAllocator.allocate.thread({
          fixtureName: "provider-session-manager-shared-runtime-b",
          projectId,
        });
        const providerSessionId = idAllocator.derive.providerSession({
          providerInstanceId: modelSelection.instanceId,
        });

        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({ idAllocator, threadId: firstThreadId, now }),
            yield* makeThreadCreatedEvent({ idAllocator, threadId: secondThreadId, now }),
          ],
        });
        const firstProviderThread = makeProviderThread({
          idAllocator,
          threadId: firstThreadId,
          providerSessionId,
          now,
        });
        const secondProviderThread = makeProviderThread({
          idAllocator,
          threadId: secondThreadId,
          providerSessionId,
          now,
        });
        const firstRunId = idAllocator.derive.run({ threadId: firstThreadId, ordinal: 1 });
        yield* eventSink.write({
          events: [
            {
              id: yield* idAllocator.allocate.event({ threadId: firstThreadId }),
              type: "provider-thread.updated",
              threadId: firstThreadId,
              driver: CODEX_DRIVER,
              occurredAt: now,
              payload: firstProviderThread,
            },
            {
              id: yield* idAllocator.allocate.event({ threadId: firstThreadId }),
              type: "provider-turn.updated",
              threadId: firstThreadId,
              runId: firstRunId,
              driver: CODEX_DRIVER,
              occurredAt: now,
              payload: {
                id: idAllocator.derive.providerTurn({
                  driver: CODEX_DRIVER,
                  nativeTurnId: "native-turn-shared-runtime-a",
                }),
                providerThreadId: firstProviderThread.id,
                nodeId: idAllocator.derive.rootNode({ runId: firstRunId }),
                runAttemptId: null,
                nativeTurnRef: null,
                ordinal: 1,
                status: "running",
                startedAt: now,
                completedAt: null,
              },
            },
          ],
        });
        const firstRuntime = yield* manager.open({
          threadId: firstThreadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        const secondRuntime = yield* manager.open({
          threadId: secondThreadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });

        assert.strictEqual(firstRuntime, secondRuntime);
        assert.equal((yield* Ref.get(state)).openCount, 1);
        const resumeSecondThread = secondRuntime.resumeThread({
          providerThread: secondProviderThread,
          threadId: secondThreadId,
          modelSelection,
          runtimePolicy,
        });
        yield* resumeSecondThread;
        yield* resumeSecondThread;
        assert.equal((yield* Ref.get(state)).resumeCount, 1);
        yield* secondRuntime.resumeThread({
          providerThread: secondProviderThread,
          threadId: secondThreadId,
          modelSelection: { ...modelSelection, model: "gpt-5.4-mini" },
          runtimePolicy,
        });
        assert.equal((yield* Ref.get(state)).resumeCount, 2);
        yield* resumeSecondThread;
        assert.equal((yield* Ref.get(state)).resumeCount, 3);
        reusable = false;
        yield* resumeSecondThread;
        assert.equal((yield* Ref.get(state)).resumeCount, 4);
        reusable = true;
        const subscribe = firstRuntime.subscribeEvents;
        assert.isDefined(subscribe);
        if (subscribe === undefined) return;
        const firstSubscription = yield* subscribe;
        const secondSubscription = yield* subscribe;
        const queue = (yield* Ref.get(state)).eventQueues.get(String(providerSessionId));
        assert.isDefined(queue);
        yield* Queue.offer(queue!, {
          type: "provider_session.updated",
          driver: CODEX_DRIVER,
          providerSession: firstRuntime.providerSession,
        });
        const received = yield* Effect.all([
          firstSubscription.events.pipe(Stream.runHead),
          secondSubscription.events.pipe(Stream.runHead),
        ]);
        assert.isTrue(received.every(Option.isSome));
        assert.isTrue(
          received.every(
            (event) => Option.isSome(event) && event.value.type === "provider_session.updated",
          ),
        );

        yield* manager.detach({ providerSessionId, threadId: secondThreadId });
        yield* manager.open({
          threadId: secondThreadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        yield* resumeSecondThread;
        assert.equal((yield* Ref.get(state)).resumeCount, 5);

        // The loaded native thread is unloaded even without a persisted row.
        assert.deepEqual((yield* Ref.get(state)).unloadedNativeThreadIds, ["native-thread"]);

        yield* manager.detach({ providerSessionId, threadId: firstThreadId });
        assert.isTrue(Option.isSome(yield* manager.get(providerSessionId)));
        assert.equal((yield* Ref.get(state)).closeCount, 0);
        assert.equal((yield* Ref.get(state)).interruptCount, 1);
        // The runtime stays up for the second thread; the first thread's
        // native state is unloaded after its turn is interrupted.
        assert.deepEqual((yield* Ref.get(state)).unloadedNativeThreadIds, [
          "native-thread",
          "native-thread",
        ]);

        yield* manager.detach({ providerSessionId, threadId: secondThreadId });
        yield* TestClock.adjust("1 second");
        yield* Effect.yieldNow;
        assert.equal((yield* Ref.get(state)).closeCount, 1);
      });

      yield* effect.pipe(
        Effect.provide(
          layerTest({ state, idleTimeoutMs: 1000, canReuseLoadedThread: () => reusable }),
        ),
      );
    }),
);

it.effect(
  "ProviderSessionManagerV2 fails an overflowing event subscriber without stalling its sibling",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread:slow-provider-subscriber");
        const providerSessionId = idAllocator.derive.providerSession({
          providerInstanceId: modelSelection.instanceId,
        });
        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });
        const runtime = yield* manager.open({
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        const slow = yield* runtime.subscribeEvents!;
        const fast = yield* runtime.subscribeEvents!;
        const queue = (yield* Ref.get(state)).eventQueues.get(String(providerSessionId))!;
        const providerThread = makeProviderThread({
          idAllocator,
          threadId,
          providerSessionId,
          now,
        });
        const ordinals = Array.from(
          { length: ProviderSessionManager.PROVIDER_EVENT_SUBSCRIBER_CAPACITY + 1 },
          (_, index) => index + 1,
        );
        const nextEvent = yield* fast.events.pipe(
          Stream.take(ordinals.length),
          Stream.runCollect,
          Effect.forkScoped,
        );
        for (const ordinal of ordinals) {
          yield* Queue.offer(queue, {
            type: "provider_thread.updated",
            driver: CODEX_DRIVER,
            providerThread: { ...providerThread, lastRunOrdinal: ordinal },
          });
        }
        assert.deepEqual(
          (yield* Fiber.join(nextEvent)).map((event) =>
            event.type === "provider_thread.updated" ? event.providerThread.lastRunOrdinal : null,
          ),
          ordinals,
        );
        const retained: number[] = [];
        const overflow = yield* slow.events.pipe(
          Stream.runForEach((event) =>
            Effect.sync(() => {
              if (event.type === "provider_thread.updated")
                retained.push(event.providerThread.lastRunOrdinal!);
            }),
          ),
          Effect.flip,
        );
        assert.instanceOf(overflow, ProviderAdapter.ProviderAdapterEventStreamError);
        const failure = makeProviderFailure({ cause: overflow });
        assert.include(failure.summary ?? failure.message, "SSHCode's queue filled up");
        assert.notEqual(failure.retryable, true);
        assert.deepEqual(retained, ordinals.slice(0, -1));
        assert.isTrue(yield* manager.isLive(providerSessionId));
      }).pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 60_000 })));
    }),
);

it.effect(
  "ProviderSessionManagerV2 re-attaching a thread waits for its in-flight unload, then reloads it",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const unloadStarted = yield* Deferred.make<void>();
      const releaseUnload = yield* Deferred.make<void>();
      // Resumes the provider had served when the unload actually reached it.
      let resumesBeforeUnload: number | undefined;
      // The unload parks after detach removed the attachment, leaving the
      // window in which the same thread's next turn re-attaches it.
      const beforeUnload = Effect.gen(function* () {
        yield* Deferred.succeed(unloadStarted, undefined);
        yield* Deferred.await(releaseUnload);
        resumesBeforeUnload = (yield* Ref.get(state)).resumeCount;
      });
      const effect = Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const now = yield* DateTime.now;
        const projectId = yield* idAllocator.allocate.project({
          fixtureName: "provider-session-manager-unload-race",
        });
        const threadId = yield* idAllocator.allocate.thread({
          fixtureName: "provider-session-manager-unload-race-a",
          projectId,
        });
        const otherThreadId = yield* idAllocator.allocate.thread({
          fixtureName: "provider-session-manager-unload-race-b",
          projectId,
        });
        const providerSessionId = idAllocator.derive.providerSession({
          providerInstanceId: modelSelection.instanceId,
        });
        const providerThread = makeProviderThread({
          idAllocator,
          threadId,
          providerSessionId,
          now,
        });
        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({ idAllocator, threadId, now }),
            yield* makeThreadCreatedEvent({ idAllocator, threadId: otherThreadId, now }),
            {
              id: yield* idAllocator.allocate.event({ threadId }),
              type: "provider-thread.updated",
              threadId,
              driver: CODEX_DRIVER,
              occurredAt: now,
              payload: providerThread,
            },
          ],
        });
        const runtime = yield* manager.open({
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        // A second thread keeps the shared runtime up after the detach.
        yield* manager.open({
          threadId: otherThreadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        // Resuming re-attaches the thread to the shared runtime.
        const resume = runtime.resumeThread({
          providerThread,
          threadId,
          modelSelection,
          runtimePolicy,
        });
        yield* resume;

        const detach = yield* manager
          .detach({ providerSessionId, threadId })
          .pipe(Effect.forkScoped);
        yield* Deferred.await(unloadStarted);
        // The same thread's next turn re-attaches while the unload is parked.
        // Give it room to run: unfixed, it reaches the provider's resume
        // here; serialized, it waits for the unload.
        const reattach = yield* resume.pipe(Effect.forkScoped);
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        yield* Deferred.succeed(releaseUnload, undefined);
        yield* Fiber.join(detach);
        yield* Fiber.join(reattach);

        // The unload reached the provider before the re-attached resume, so
        // that resume reloads the thread instead of being torn down after it.
        assert.equal(resumesBeforeUnload, 1);
        assert.equal((yield* Ref.get(state)).resumeCount, 2);
        assert.deepEqual((yield* Ref.get(state)).unloadedNativeThreadIds, ["native-thread"]);
        assert.isTrue(Option.isSome(yield* manager.get(providerSessionId)));
      });

      yield* effect.pipe(
        Effect.provide(layerTest({ state, idleTimeoutMs: 1000, beforeUnload })),
        Effect.scoped,
      );
    }),
);

function runIdleThreadUnloadScenario(
  name: string,
  scenario: (input: {
    readonly state: Ref.Ref<TestProviderRuntimeState>;
    readonly manager: ProviderSessionManager.ProviderSessionManagerV2Shape;
    readonly providerSessionId: ProviderSessionId;
    readonly threadA: ThreadId;
    /** Starts run `ordinal` on a thread and returns once the provider accepted it. */
    readonly startTurn: (threadId: ThreadId, ordinal: number) => Effect.Effect<void>;
    /** Ends run `ordinal` on a thread and waits for the session to process it. */
    readonly endTurn: (threadId: ThreadId, ordinal: number) => Effect.Effect<void>;
    readonly resume: (threadId: ThreadId) => Effect.Effect<void>;
  }) => Effect.Effect<void, ProviderSessionManager.ProviderSessionManagerV2Error>,
  options: { readonly hasPendingBackgroundWorkForThread?: Effect.Effect<boolean> } = {},
) {
  return Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    yield* Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const threadA = ThreadId.make(`thread-provider-session-manager-${name}-a`);
      const threadB = ThreadId.make(`thread-provider-session-manager-${name}-b`);
      const providerSessionId = idAllocator.derive.providerSession({
        providerInstanceId: modelSelection.instanceId,
      });
      yield* eventSink.write({
        events: [
          yield* makeThreadCreatedEvent({ idAllocator, threadId: threadA, now }),
          yield* makeThreadCreatedEvent({ idAllocator, threadId: threadB, now }),
        ],
      });
      const runtime = yield* manager.open({
        threadId: threadA,
        providerSessionId,
        modelSelection,
        runtimePolicy,
      });
      yield* manager.open({ threadId: threadB, providerSessionId, modelSelection, runtimePolicy });
      const providerThreadOf = (threadId: ThreadId) =>
        makeProviderThread({
          idAllocator,
          threadId,
          providerSessionId,
          now,
          nativeThreadId: `native-${threadId}`,
        });
      const resume = (threadId: ThreadId) =>
        runtime
          .resumeThread({
            providerThread: providerThreadOf(threadId),
            threadId,
            modelSelection,
            runtimePolicy,
          })
          .pipe(Effect.asVoid, Effect.orDie);
      const startTurn = (threadId: ThreadId, ordinal: number) =>
        Effect.gen(function* () {
          yield* resume(threadId);
          const runId = idAllocator.derive.run({ threadId, ordinal });
          yield* runtime.startTurn({
            appThread: (yield* projectionStore.getThreadProjection(threadId)).thread,
            threadId,
            runId,
            runOrdinal: ordinal,
            providerTurnOrdinal: ordinal,
            attemptId: idAllocator.derive.runAttempt({ runId, attemptOrdinal: 1 }),
            rootNodeId: idAllocator.derive.rootNode({ runId }),
            providerThread: providerThreadOf(threadId),
            message: {
              createdBy: "user",
              creationSource: "web",
              messageId: yield* idAllocator.allocate.message({ threadId, ordinal }),
              text: "turn",
              attachments: [],
            },
            modelSelection,
            runtimePolicy,
          });
        }).pipe(Effect.orDie);
      const subscribe = runtime.subscribeEvents;
      assert.isDefined(subscribe);
      const endTurn = (threadId: ThreadId, ordinal: number) =>
        Effect.scoped(
          Effect.gen(function* () {
            // The pump hands an event to subscribers only after the session
            // has processed it, so receiving it is the receipt.
            const subscription = yield* Effect.acquireRelease(subscribe!, (sub) => sub.close);
            const received = yield* subscription.events.pipe(
              Stream.filter((event) => event.type === "turn.terminal"),
              Stream.runHead,
              Effect.forkScoped,
            );
            const queue = (yield* Ref.get(state)).eventQueues.get(String(providerSessionId));
            assert.isDefined(queue);
            yield* Queue.offer(queue!, {
              type: "turn.terminal",
              driver: CODEX_DRIVER,
              providerThreadId: providerThreadOf(threadId).id,
              providerTurnId: idAllocator.derive.providerTurn({
                driver: CODEX_DRIVER,
                nativeTurnId: `native-turn-${threadId}-${ordinal}`,
              }),
              runOrdinal: ordinal,
              status: "completed",
              failure: null,
              threadDisposition: "reusable",
            });
            yield* Fiber.join(received);
          }),
        ).pipe(Effect.orDie);

      // B's running turn keeps the shared runtime itself busy throughout.
      yield* startTurn(threadB, 1);
      yield* scenario({
        state,
        manager,
        providerSessionId,
        threadA,
        startTurn,
        endTurn,
        resume,
      });
    }).pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 1000,
          ...(options.hasPendingBackgroundWorkForThread === undefined
            ? {}
            : { hasPendingBackgroundWorkForThread: options.hasPendingBackgroundWorkForThread }),
        }),
      ),
    );
  });
}

it.effect(
  "ProviderSessionManagerV2 unloads a shared-runtime thread whose start stopped before its turn",
  () =>
    runIdleThreadUnloadScenario(
      "idle-unload-no-turn",
      ({ state, threadA, startTurn, endTurn, resume }) =>
        Effect.gen(function* () {
          yield* startTurn(threadA, 1);
          yield* endTurn(threadA, 1);
          yield* TestClock.adjust("500 millis");
          // The next message loads the thread, and is stopped before its turn starts.
          yield* resume(threadA);
          yield* TestClock.adjust("1 second");
          assert.deepEqual((yield* Ref.get(state)).unloadedNativeThreadIds, [`native-${threadA}`]);
        }),
    ),
);

it.effect(
  "ProviderSessionManagerV2 unloads a shared-runtime thread left idle, and reloads it on its next turn",
  () =>
    runIdleThreadUnloadScenario(
      "idle-unload",
      ({ state, manager, providerSessionId, threadA, startTurn, endTurn, resume }) =>
        Effect.gen(function* () {
          yield* startTurn(threadA, 1);
          assert.equal((yield* Ref.get(state)).resumeCount, 2);
          yield* endTurn(threadA, 1);

          // A follow-up before the timeout keeps the thread loaded.
          yield* TestClock.adjust("500 millis");
          yield* startTurn(threadA, 2);
          yield* TestClock.adjust("1 second");
          assert.deepEqual((yield* Ref.get(state)).unloadedNativeThreadIds, []);

          // Idle for the full timeout after its last turn, A is unloaded while
          // the runtime stays up for B.
          yield* endTurn(threadA, 2);
          yield* TestClock.adjust("1 second");
          assert.deepEqual((yield* Ref.get(state)).unloadedNativeThreadIds, [`native-${threadA}`]);
          assert.isTrue(Option.isSome(yield* manager.get(providerSessionId)));
          assert.equal((yield* Ref.get(state)).closeCount, 0);

          // The next turn's resume reaches the provider and reloads A.
          const resumes = (yield* Ref.get(state)).resumeCount;
          yield* resume(threadA);
          assert.equal((yield* Ref.get(state)).resumeCount, resumes + 1);
        }),
    ),
);

it.effect(
  "ProviderSessionManagerV2 keeps an idle shared-runtime thread loaded while its background work runs",
  () =>
    Effect.gen(function* () {
      const pendingWork = yield* Ref.make(true);
      yield* runIdleThreadUnloadScenario(
        "idle-unload-pinned",
        ({ state, threadA, startTurn, endTurn }) =>
          Effect.gen(function* () {
            yield* startTurn(threadA, 1);
            yield* endTurn(threadA, 1);
            yield* TestClock.adjust("3 seconds");
            assert.deepEqual((yield* Ref.get(state)).unloadedNativeThreadIds, []);

            yield* Ref.set(pendingWork, false);
            yield* TestClock.adjust("1 second");
            assert.deepEqual((yield* Ref.get(state)).unloadedNativeThreadIds, [
              `native-${threadA}`,
            ]);
          }),
        { hasPendingBackgroundWorkForThread: Ref.get(pendingWork) },
      );
    }),
);

it.effect(
  "ProviderSessionManagerV2 rejects a second thread when the provider runtime is exclusive",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const effect = Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const now = yield* DateTime.now;
        const projectId = yield* idAllocator.allocate.project({
          fixtureName: "provider-session-manager-exclusive-runtime",
        });
        const firstThreadId = yield* idAllocator.allocate.thread({
          fixtureName: "provider-session-manager-exclusive-runtime-a",
          projectId,
        });
        const secondThreadId = yield* idAllocator.allocate.thread({
          fixtureName: "provider-session-manager-exclusive-runtime-b",
          projectId,
        });
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId: firstThreadId,
        });
        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({ idAllocator, threadId: firstThreadId, now }),
            yield* makeThreadCreatedEvent({ idAllocator, threadId: secondThreadId, now }),
          ],
        });

        yield* manager.open({
          threadId: firstThreadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        const error = yield* manager
          .open({
            threadId: secondThreadId,
            providerSessionId,
            modelSelection,
            runtimePolicy,
          })
          .pipe(Effect.flip);

        assert.equal(error._tag, "ProviderSessionOpenError");
        assert.equal((yield* Ref.get(state)).openCount, 1);
      });

      yield* effect.pipe(
        Effect.provide(
          layerTest({ state, idleTimeoutMs: 1000, capabilities: ExclusiveCapabilities }),
        ),
      );
    }),
);

it.effect.each(["missing", "file"] as const)(
  "rejects a %s workspace before opening a provider session",
  (workspaceState) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const root = yield* fileSystem.makeTempDirectoryScoped();
      const cwd = `${root}/workspace`;
      if (workspaceState === "file") yield* fileSystem.writeFileString(cwd, "not a directory");
      const state = yield* Ref.make(emptyState);
      yield* Effect.gen(function* () {
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const threadId = ThreadId.make(`thread-${workspaceState}-workspace`);
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });
        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({
              idAllocator,
              threadId,
              now: yield* DateTime.now,
            }),
          ],
        });
        const error = yield* manager
          .open({
            threadId,
            providerSessionId,
            modelSelection,
            runtimePolicy: { ...runtimePolicy, cwd },
          })
          .pipe(Effect.flip);
        assert.instanceOf(error, ProviderWorkspaceMissingError);
        assert.include(error.message, cwd);
        assert.include(error.message, "Put the folder back there, then try again.");
        assert.equal((yield* Ref.get(state)).openCount, 0);
        assert.isTrue(Option.isNone(yield* manager.get(providerSessionId)));
        assert.deepEqual(
          (yield* projectionStore.getThreadProjection(threadId)).providerSessions,
          [],
        );
      }).pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 60_000 })));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "rejects a deleted workspace before reusing a live session without changing its state",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const root = yield* fileSystem.makeTempDirectoryScoped();
      const cwd = `${root}/workspace`;
      yield* fileSystem.makeDirectory(cwd);
      const state = yield* Ref.make(emptyState);
      yield* Effect.gen(function* () {
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const threadId = ThreadId.make("thread-deleted-live-workspace");
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });
        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({
              idAllocator,
              threadId,
              now: yield* DateTime.now,
            }),
          ],
        });
        const input = {
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy: { ...runtimePolicy, cwd },
        };
        const runtime = yield* manager.open(input);
        const before = yield* projectionStore.getThreadProjection(threadId);
        yield* fileSystem.remove(cwd, { recursive: true });
        const error = yield* manager.open(input).pipe(Effect.flip);
        assert.instanceOf(error, ProviderWorkspaceMissingError);
        assert.equal((yield* Ref.get(state)).openCount, 1);
        assert.equal((yield* Ref.get(state)).closeCount, 0);
        assert.strictEqual(Option.getOrThrow(yield* manager.get(providerSessionId)), runtime);
        assert.deepEqual(
          (yield* projectionStore.getThreadProjection(threadId)).providerSessions,
          before.providerSessions,
        );
      }).pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 60_000 })));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "ProviderSessionManagerV2 applies project device access independently of browser access",
  () =>
    Effect.gen(function* () {
      const enabled = yield* runBrowserAccessScenario({
        enableAgentBrowserAccess: false,
        projectOverride: false,
        deviceOverride: true,
        enableDeviceSupport: true,
      });
      assert.isTrue(enabled?.capabilities?.has("device"));
      assert.isFalse(enabled?.browserToolsAvailable);
      const denied = yield* runBrowserAccessScenario({
        enableAgentBrowserAccess: false,
        projectOverride: false,
        deviceOverride: true,
        enableDeviceSupport: true,
        projectExists: false,
      });
      assert.isFalse(denied?.capabilities?.has("device"));
      const linux = yield* runBrowserAccessScenario({
        enableAgentBrowserAccess: true,
        projectOverride: true,
        deviceOverride: true,
        enableDeviceSupport: true,
        hostPlatform: "linux",
      });
      assert.isFalse(linux?.capabilities?.has("device"));
      assert.isTrue(linux?.browserToolsAvailable);
    }),
);

it.effect("ProviderSessionManagerV2 withholds device tools while device support is off", () =>
  Effect.gen(function* () {
    const global = yield* runBrowserAccessScenario({
      enableAgentBrowserAccess: false,
      projectOverride: false,
      enableAgentDeviceAccess: true,
      enableDeviceSupport: false,
    });
    assert.isFalse(
      global?.capabilities?.has("device"),
      "global agent device access granted device tools with device support off",
    );
    const project = yield* runBrowserAccessScenario({
      enableAgentBrowserAccess: false,
      projectOverride: false,
      deviceOverride: true,
      enableDeviceSupport: false,
    });
    assert.isFalse(
      project?.capabilities?.has("device"),
      "project agent device access granted device tools with device support off",
    );
    const missingProject = yield* runBrowserAccessScenario({
      enableAgentBrowserAccess: false,
      projectOverride: false,
      enableAgentDeviceAccess: true,
      enableDeviceSupport: false,
      projectExists: false,
    });
    assert.isFalse(
      missingProject?.capabilities?.has("device"),
      "agent device access granted device tools with device support off for a missing project",
    );
  }),
);

it.effect(
  "confirmed release reports a hung close even when a previous release removed the runtime",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const reached = yield* Deferred.make<void>();
      yield* Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        const ids = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const threadId = ThreadId.make("confirmed-release");
        const providerSessionId = yield* ids.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });
        yield* sink.write({
          events: [
            yield* makeThreadCreatedEvent({ idAllocator: ids, threadId, now: yield* DateTime.now }),
          ],
        });
        yield* manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });
        const original = yield* manager
          .release({ providerSessionId, reason: "manual_shutdown" })
          .pipe(Effect.forkChild);
        yield* Deferred.await(reached);
        assert.isFalse(yield* manager.isLive(providerSessionId));
        const confirmed = yield* manager.releaseConfirmed!(providerSessionId).pipe(
          Effect.exit,
          Effect.forkChild,
        );
        yield* TestClock.adjust("10 seconds");
        assert.isTrue(Exit.isFailure(yield* Fiber.join(confirmed)));
        assert.equal((yield* Ref.get(state)).closeCount, 0);
        yield* TestClock.adjust("20 seconds");
        yield* Fiber.join(original);
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 60_000,
            hangSessionScopeClose: true,
            scopeCloseReached: reached,
          }),
        ),
      );
    }),
);

it.effect("confirmed release returns after the scope's process finalizer runs", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    yield* Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const ids = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const threadId = ThreadId.make("confirmed-release-success");
      const providerSessionId = yield* ids.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });
      yield* sink.write({
        events: [
          yield* makeThreadCreatedEvent({ idAllocator: ids, threadId, now: yield* DateTime.now }),
        ],
      });
      yield* manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });
      yield* manager.releaseConfirmed!(providerSessionId);
      assert.equal((yield* Ref.get(state)).closeCount, 1);
      assert.isFalse(yield* manager.isLive(providerSessionId));
    }).pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 60_000 })));
  }),
);

it.effect(
  "confirmed release also waits for a hung predecessor after a replacement runtime closes",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const reached = yield* Deferred.make<void>();
      yield* Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        const ids = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const threadId = ThreadId.make("confirmed-predecessor");
        const providerSessionId = yield* ids.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });
        yield* sink.write({
          events: [
            yield* makeThreadCreatedEvent({ idAllocator: ids, threadId, now: yield* DateTime.now }),
          ],
        });
        yield* manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });
        const original = yield* manager
          .release({ providerSessionId, reason: "manual_shutdown" })
          .pipe(Effect.forkChild);
        yield* Deferred.await(reached);
        yield* manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });
        const confirmed = yield* manager.releaseConfirmed!(providerSessionId).pipe(
          Effect.exit,
          Effect.forkChild,
        );
        yield* TestClock.adjust("10 seconds");
        assert.isTrue(Exit.isFailure(yield* Fiber.join(confirmed)));
        assert.equal((yield* Ref.get(state)).closeCount, 1);
        yield* TestClock.adjust("20 seconds");
        yield* Fiber.join(original);
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 60_000,
            hangFirstSessionScopeClose: true,
            scopeCloseReached: reached,
          }),
        ),
      );
    }),
);

it.effect.each([
  { how: "idle", handsOver: true },
  { how: "switch", handsOver: true },
  { how: "switch in a turn", handsOver: false },
  { how: "stop", handsOver: false },
  { how: "archive", handsOver: false },
  { how: "sign-out", handsOver: false },
  { how: "shutdown", handsOver: false },
] as const)(
  "ProviderSessionManagerV2 hands over what an agent leaves running: $how",
  ({ how, handsOver }) =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const log: Array<unknown> = [];
      const closed = yield* Deferred.make<void>();
      yield* Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        const ids = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("leaves-a-server-running");
        const providerSessionId = yield* ids.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });
        yield* sink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator: ids, threadId, now })],
        });
        const runtime = yield* manager.open({
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        yield* TestClock.adjust("1 second");
        const providerThread = makeProviderThread({
          idAllocator: ids,
          threadId,
          providerSessionId,
          now,
        });
        const runId = ids.derive.run({ threadId, ordinal: 1 });
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        yield* runtime.startTurn({
          appThread: (yield* projections.getThreadProjection(threadId)).thread,
          threadId,
          runId,
          runOrdinal: 1,
          providerTurnOrdinal: 1,
          attemptId: ids.derive.runAttempt({ runId, attemptOrdinal: 1 }),
          rootNodeId: ids.derive.rootNode({ runId }),
          providerThread,
          message: {
            createdBy: "user",
            creationSource: "web",
            messageId: yield* ids.allocate.message({ threadId, ordinal: 1 }),
            text: "start a dev server",
            attachments: [],
          },
          modelSelection,
          runtimePolicy,
        });
        if (how !== "switch in a turn") {
          const { events } = yield* runtime.subscribeEvents!;
          const queue = (yield* Ref.get(state)).eventQueues.get(String(providerSessionId));
          yield* Queue.offer(queue!, {
            type: "turn.terminal",
            driver: CODEX_DRIVER,
            providerThreadId: providerThread.id,
            providerTurnId: ids.derive.providerTurn({
              driver: CODEX_DRIVER,
              nativeTurnId: "native-turn",
            }),
            runOrdinal: 1,
            status: "completed",
            failure: null,
            threadDisposition: "reusable",
          });
          yield* Stream.runHead(events);
        }
        assert.deepEqual(log, []);
        if (how === "idle") yield* TestClock.adjust("1 minute");
        else if (how === "switch" || how === "switch in a turn")
          yield* manager.detach({ providerSessionId, threadId, detail: SELECTION_CHANGED });
        else if (how === "archive")
          yield* manager.detach({ providerSessionId, threadId, detail: "Thread archived." });
        else if (how === "stop")
          yield* manager.release({ providerSessionId, reason: "manual_shutdown" });
        else if (how === "sign-out") yield* manager.closeInstance(modelSelection.instanceId);
        else yield* manager.shutdown;
        yield* Deferred.await(closed);
        assert.deepEqual(log, [
          ...(handsOver
            ? [
                {
                  unit: "t3code-codex-1.scope",
                  threadId,
                  instanceId: modelSelection.instanceId,
                  turnBeganAt: 1_000,
                },
              ]
            : []),
        ]);
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 60_000,
            capabilities: ExclusiveCapabilities,
            scopeUnit: "t3code-codex-1.scope",
            closed,
          }),
        ),
        Effect.provideService(AgentScope, {
          ...AgentScope.defaultValue(),
          handOver: (input) => Effect.sync(() => void log.push(input)),
          endLeft: (owner) => Effect.sync(() => void log.push(owner)),
        }),
      );
    }),
);

it.effect(
  "ProviderSessionManagerV2 ends what a planned restart keeps apart before the agent hears of it",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const log: Array<unknown> = [];
      yield* Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        const ids = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("restarts-with-a-long-command");
        const session = {
          threadId,
          providerSessionId: yield* ids.allocate.providerSession({
            providerInstanceId: modelSelection.instanceId,
            threadId,
          }),
          modelSelection,
          runtimePolicy,
        };
        yield* sink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator: ids, threadId, now })],
        });
        yield* manager.open(session);
        assert.deepEqual(yield* manager.scopedAgents!, [
          {
            unit: "t3code-codex-1.scope",
            driver: CODEX_DRIVER,
            instanceId: modelSelection.instanceId,
            threadIds: new Set([threadId]),
          },
        ]);
        yield* manager.release({
          providerSessionId: session.providerSessionId,
          reason: "manual_shutdown",
        });
        assert.deepEqual(log, []);
        yield* manager.open(session);
        yield* manager.shutdown;
        assert.deepEqual(log, [["t3code-codex-1.scope", 1]]);
        assert.equal((yield* Ref.get(state)).closeCount, 2);
      }).pipe(
        Effect.provide(
          layerTest({ state, idleTimeoutMs: 60_000, scopeUnit: "t3code-codex-1.scope" }),
        ),
        Effect.provideService(AgentScope, {
          ...AgentScope.defaultValue(),
          endLeaving: (unit) =>
            Ref.get(state).pipe(Effect.map(({ closeCount }) => void log.push([unit, closeCount]))),
        }),
      );
    }),
);

it.effect("ProviderSessionManagerV2 ends what idle agents left in chats that are over", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const over = ["deleted", "archived", "settled"] as const;
    const written = yield* Deferred.make<void>();
    const ended = yield* Queue.unbounded<string>();
    yield* Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const ids = yield* IdAllocator.IdAllocatorV2;
      yield* ProviderSessionManager.ProviderSessionManagerV2;
      const now = yield* DateTime.now;
      for (const id of ["open", ...over]) {
        const created = yield* makeThreadCreatedEvent({
          idAllocator: ids,
          threadId: ThreadId.make(id),
          now,
        });
        if (created.type !== "thread.created") continue;
        yield* sink.write({
          events: [
            {
              ...created,
              payload: {
                ...created.payload,
                ...(id === "deleted" && { deletedAt: now }),
                ...(id === "archived" && { archivedAt: now }),
                ...(id === "settled" && { settledOverride: "settled" as const, settledAt: now }),
              },
            },
          ],
        });
      }
      yield* Deferred.succeed(written, undefined);
      assert.deepEqual(yield* Queue.takeN(ended, 4), ["unknown", ...over]);
      assert.equal(yield* Queue.size(ended), 0);
    }).pipe(
      Effect.provide(layerTest({ state, idleTimeoutMs: 60_000 })),
      Effect.provideService(AgentScope, {
        ...AgentScope.defaultValue(),
        left: Deferred.await(written).pipe(
          Effect.as(["unknown", ...over, "open"].map((threadId) => ({ threadId }))),
        ),
        endLeft: (owner) =>
          Queue.offer(ended, "threadId" in owner ? owner.threadId : "account").pipe(Effect.asVoid),
      }),
    );
  }),
);

it.effect(
  "ProviderSessionManagerV2 starts a new program when the old one ends during the open",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const armed = yield* Ref.make(false);
      const checking = yield* Deferred.make<void>();
      const checked = yield* Deferred.make<void>();
      yield* Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        const ids = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const threadId = ThreadId.make("open-during-release");
        const providerSessionId = yield* ids.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });
        yield* sink.write({
          events: [
            yield* makeThreadCreatedEvent({ idAllocator: ids, threadId, now: yield* DateTime.now }),
          ],
        });
        const input = { threadId, providerSessionId, modelSelection, runtimePolicy };
        const first = yield* manager.open(input);
        yield* Ref.set(armed, true);

        // The next message checks the idle program while its idle time runs out.
        const opening = yield* manager.open(input).pipe(Effect.forkChild);
        yield* Deferred.await(checking);
        yield* manager.release({ providerSessionId, reason: "idle_timeout" });
        assert.isFalse(yield* manager.isLive(providerSessionId));
        yield* Deferred.succeed(checked, undefined);

        const second = yield* Fiber.join(opening);
        assert.isTrue(yield* manager.isLive(providerSessionId));
        assert.notStrictEqual(second, first);
        assert.equal((yield* Ref.get(state)).openCount, 2);
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 60_000,
            programReplaced: Effect.gen(function* () {
              if (yield* Ref.getAndSet(armed, false)) {
                yield* Deferred.succeed(checking, undefined);
                yield* Deferred.await(checked);
              }
              return false;
            }),
          }),
        ),
      );
    }),
);

it.effect("ProviderSessionManagerV2 ends the program of a release that is stopped halfway", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const armed = yield* Ref.make(false);
    const reading = yield* Deferred.make<void>();
    const read = yield* Deferred.make<void>();
    const closed = yield* Deferred.make<void>();
    yield* Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const ids = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const threadId = ThreadId.make("stopped-release");
      const providerSessionId = yield* ids.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });
      yield* sink.write({
        events: [
          yield* makeThreadCreatedEvent({ idAllocator: ids, threadId, now: yield* DateTime.now }),
        ],
      });
      yield* manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });
      yield* Ref.set(armed, true);

      // A Stop cancels the message whose start was replacing this session.
      const detaching = yield* manager
        .detach({ providerSessionId, threadId, detail: "Tools changed." })
        .pipe(Effect.forkChild);
      yield* Deferred.await(reading);
      const stopping = yield* Fiber.interrupt(detaching).pipe(Effect.forkChild);
      yield* Effect.yieldNow;
      yield* Deferred.succeed(read, undefined);
      yield* Fiber.join(stopping);

      assert.isFalse(yield* manager.isLive(providerSessionId));
      const ended = yield* Deferred.await(closed).pipe(
        Effect.timeoutOption("5 seconds"),
        TestClock.withLive,
      );
      assert.isTrue(Option.isSome(ended), "the program was left running");
    }).pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 60_000,
          capabilities: ExclusiveCapabilities,
          closed,
          afterGetThreadRecords: () =>
            Effect.gen(function* () {
              if (!(yield* Ref.getAndSet(armed, false))) return;
              yield* Deferred.succeed(reading, undefined);
              yield* Deferred.await(read);
            }),
        }),
      ),
    );
  }),
);

it.effect("ProviderSessionManagerV2 ends the program of a release that ends before it", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const armed = yield* Ref.make(false);
    const closed = yield* Deferred.make<void>();
    yield* Effect.gen(function* () {
      const { manager, thread, session, open, token, works } = yield* toolCredentials;
      const threadId = yield* thread("cut-release");
      yield* open(threadId, session("cut-release"));
      const used = yield* token(threadId);
      yield* Ref.set(armed, true);
      assert.isTrue(Exit.isFailure(yield* Effect.exit(manager.close(session("cut-release")))));

      const ended = yield* Deferred.await(closed).pipe(
        Effect.timeoutOption("5 seconds"),
        TestClock.withLive,
      );
      assert.isTrue(Option.isSome(ended), "the program was left running");
      assert.isFalse(yield* works(used));
      yield* manager.closeInstance(modelSelection.instanceId);
    }).pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 60_000,
          closed,
          // The release reads what the program leaves behind, and is cut off there.
          afterGetThreadRecords: () =>
            Effect.flatMap(Ref.getAndSet(armed, false), (cut) =>
              cut ? Effect.sync(() => Fiber.getCurrent()!.interruptUnsafe()) : Effect.void,
            ),
        }),
      ),
    );
  }),
);

it.effect("a close that failed in part does not refuse every later confirmed release", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const gate = yield* Deferred.make<void>();
    yield* Deferred.die(gate, "The program's log could not be closed.");
    yield* Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const ids = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const threadId = ThreadId.make("confirmed-after-failure");
      const providerSessionId = yield* ids.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });
      yield* sink.write({
        events: [
          yield* makeThreadCreatedEvent({ idAllocator: ids, threadId, now: yield* DateTime.now }),
        ],
      });
      yield* manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });
      const first = yield* Effect.exit(manager.releaseConfirmed!(providerSessionId));
      assert.isTrue(Exit.isFailure(first));
      assert.equal((yield* Ref.get(state)).closeCount, 1);
      yield* manager.releaseConfirmed!(providerSessionId);
    }).pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 60_000,
          hangSessionScopeClose: true,
          scopeCloseGate: gate,
        }),
      ),
    );
  }),
);

it.effect("a confirmed release that takes too long still cancels the open questions", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const reached = yield* Deferred.make<void>();
    const gate = yield* Deferred.make<void>();
    yield* Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const ids = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("confirmed-slow");
      const providerSessionId = yield* ids.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });
      const providerThread = makeProviderThread({
        idAllocator: ids,
        threadId,
        providerSessionId,
        now,
      });
      yield* sink.write({
        events: [yield* makeThreadCreatedEvent({ idAllocator: ids, threadId, now })],
      });
      yield* sink.write({
        events: (yield* makePendingRuntimeRequestEvents({
          idAllocator: ids,
          threadId,
          providerSessionId,
          providerThread,
          now,
        })).events,
      });
      yield* manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });

      const confirmed = yield* manager.releaseConfirmed!(providerSessionId).pipe(
        Effect.exit,
        Effect.forkChild,
      );
      yield* Deferred.await(reached);
      yield* TestClock.adjust("10 seconds");
      assert.isTrue(Exit.isFailure(yield* Fiber.join(confirmed)));
      yield* Deferred.succeed(gate, undefined);
      // The next try finds the program gone and everything it left settled.
      yield* manager.releaseConfirmed!(providerSessionId);

      const projection = yield* projectionStore.getThreadProjection(threadId);
      assert.equal(projection.providerSessions.at(-1)?.status, "stopped");
      assert.equal(projection.runtimeRequests.at(-1)?.status, "cancelled");
    }).pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 60_000,
          hangSessionScopeClose: true,
          scopeCloseReached: reached,
          scopeCloseGate: gate,
        }),
      ),
    );
  }),
);

it.effect(
  "ProviderSessionManagerV2 a closing program's last turn end leaves its successor busy",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const reached = yield* Deferred.make<void>();
      yield* Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        const ids = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("successor-busy");
        const providerSessionId = yield* ids.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });
        const providerThread = makeProviderThread({
          idAllocator: ids,
          threadId,
          providerSessionId,
          now,
        });
        yield* sink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator: ids, threadId, now })],
        });
        const input = { threadId, providerSessionId, modelSelection, runtimePolicy };
        yield* manager.open(input);
        const closingEvents = (yield* Ref.get(state)).eventQueues.get(String(providerSessionId))!;
        const releasing = yield* manager
          .release({ providerSessionId, reason: "runtime_error" })
          .pipe(Effect.forkChild);
        yield* Deferred.await(reached);

        // The same run starts again on a new program while the old one is still closing.
        const successor = yield* manager.open(input);
        const runId = ids.derive.run({ threadId, ordinal: 1 });
        yield* successor.startTurn({
          appThread: (yield* projectionStore.getThreadProjection(threadId)).thread,
          threadId,
          runId,
          runOrdinal: 1,
          providerTurnOrdinal: 1,
          attemptId: ids.derive.runAttempt({ runId, attemptOrdinal: 2 }),
          rootNodeId: ids.derive.rootNode({ runId }),
          providerThread,
          message: {
            createdBy: "user",
            creationSource: "web",
            messageId: yield* ids.allocate.message({ threadId, ordinal: 1 }),
            text: "A long job",
            attachments: [],
          },
          modelSelection,
          runtimePolicy,
        });
        yield* Queue.offer(closingEvents, {
          type: "turn.terminal",
          driver: CODEX_DRIVER,
          providerThreadId: providerThread.id,
          providerTurnId: ids.derive.providerTurn({ driver: CODEX_DRIVER, nativeTurnId: "old" }),
          runOrdinal: 1,
          status: "interrupted",
          failure: null,
          threadDisposition: "reusable",
        });
        yield* TestClock.adjust("30 seconds");
        yield* Fiber.join(releasing);
        yield* TestClock.adjust("2 minutes");

        assert.isTrue(yield* manager.isLive(providerSessionId), "the running turn was cut off");
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 60_000,
            hangFirstSessionScopeClose: true,
            scopeCloseReached: reached,
          }),
        ),
      );
    }),
);

it.effect(
  "ProviderSessionManagerV2 reads pending runtime requests and cards in one snapshot so a concurrent answer cannot produce a failed card with questionAnswer",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const releaseReadCount = yield* Ref.make(0);
      const answerEventsRef = yield* Ref.make<ReadonlyArray<OrchestrationV2DomainEvent>>([]);
      const answeredRef = yield* Ref.make(false);

      const effect = Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const now = yield* DateTime.now;
        const projectId = yield* idAllocator.allocate.project({
          fixtureName: "provider-session-manager-release-interleave",
        });
        const threadId = yield* idAllocator.allocate.thread({
          fixtureName: "provider-session-manager-release-interleave",
          projectId,
        });
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });
        const providerThread = makeProviderThread({
          idAllocator,
          threadId,
          providerSessionId,
          now,
        });

        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });
        const pendingRequest = yield* makePendingRuntimeRequestEvents({
          idAllocator,
          threadId,
          providerSessionId,
          providerThread,
          now,
        });
        const pendingEvents = pendingRequest.events.map((event) =>
          event.type === "turn-item.updated"
            ? {
                ...event,
                payload: {
                  ...event.payload,
                  type: "user_input_request" as const,
                  questions: [
                    {
                      id: "q1",
                      header: "Target",
                      question: "Proceed?",
                      options: [],
                      allowCustomAnswer: true,
                    },
                  ],
                },
              }
            : event,
        );
        yield* eventSink.write({ events: pendingEvents });
        yield* manager.open({
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });

        // Build the exact events runtime-request.respond emits when the user answers.
        const initialProjection = yield* projectionStore.getThreadProjection(threadId);
        const initialRequest = initialProjection.runtimeRequests.find(
          (candidate) => candidate.id === pendingRequest.requestId,
        )!;
        const initialNode = initialProjection.nodes.find(
          (candidate) => candidate.id === initialRequest.nodeId,
        )!;
        const initialItem = initialProjection.turnItems.find(
          (candidate) =>
            candidate.type === "user_input_request" && candidate.requestId === initialRequest.id,
        )!;
        assert.equal(initialItem.type, "user_input_request");
        if (initialItem.type !== "user_input_request") return;

        yield* Ref.set(answerEventsRef, [
          {
            id: yield* idAllocator.allocate.event({ threadId, providerSessionId }),
            type: "runtime-request.updated",
            threadId,
            nodeId: initialRequest.nodeId,
            driver: providerThread.driver,
            occurredAt: now,
            payload: {
              ...initialRequest,
              status: "resolved",
              resolvedAt: now,
            },
          },
          {
            id: yield* idAllocator.allocate.event({ threadId, providerSessionId }),
            type: "node.updated",
            threadId,
            nodeId: initialNode.id,
            driver: providerThread.driver,
            occurredAt: now,
            payload: {
              ...initialNode,
              status: "completed",
              completedAt: now,
            },
          },
          {
            id: yield* idAllocator.allocate.event({ threadId, providerSessionId }),
            type: "turn-item.updated",
            threadId,
            nodeId: initialItem.nodeId ?? undefined,
            driver: providerThread.driver,
            occurredAt: now,
            payload: {
              ...initialItem,
              status: "completed",
              completedAt: now,
              updatedAt: now,
              questionAnswer: {
                requestId: initialRequest.id,
                answers: { q1: "yes" },
                attachmentsByQuestionId: {},
                questionTextById: { q1: "Proceed?" },
              },
            },
          },
        ]);

        yield* manager.release({
          providerSessionId,
          reason: "runtime_error",
          detail: "process exited",
        });

        const reads = yield* Ref.get(releaseReadCount);
        assert.equal(reads, 1);

        const finalProjection = yield* projectionStore.getThreadProjection(threadId);
        const finalItem = finalProjection.turnItems.find(
          (candidate) =>
            candidate.type === "user_input_request" && candidate.requestId === initialRequest.id,
        );
        assert.isDefined(finalItem);
        assert.equal(finalItem?.type, "user_input_request");
        if (finalItem?.type === "user_input_request") {
          assert.isFalse(
            finalItem.status === "failed" && finalItem.questionAnswer !== undefined,
            "release must never mix an older pending request with a newer answered card",
          );
        }
      });

      yield* effect.pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 1000,
            afterGetThreadRecords: ({ fields, eventSink }) =>
              Effect.gen(function* () {
                if (
                  !fields.includes("runtimeRequests") &&
                  !fields.includes("nodes") &&
                  !fields.includes("turnItems")
                ) {
                  return;
                }
                const answerEvents = yield* Ref.get(answerEventsRef);
                if (answerEvents.length === 0) return;
                yield* Ref.update(releaseReadCount, (count) => count + 1);
                const alreadyAnswered = yield* Ref.getAndSet(answeredRef, true);
                if (!alreadyAnswered) {
                  yield* eventSink.write({ events: answerEvents }).pipe(Effect.orDie);
                }
              }),
          }),
        ),
      );
    }),
);

it.effect(
  "ProviderSessionManagerV2 keeps idle leaf subagents alive for the full 30 minutes when there is no memory pressure",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const effect = Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const now = yield* DateTime.now;
        const rootThreadId = ThreadId.make("thread-provider-session-manager-no-pressure-root");
        const leafThreadId = ThreadId.make("thread-provider-session-manager-no-pressure-leaf");
        const leafSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId: leafThreadId,
        });

        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({ idAllocator, threadId: rootThreadId, now }),
            yield* makeThreadCreatedEvent({
              idAllocator,
              threadId: leafThreadId,
              now,
              creationSource: "server",
              lineage: {
                parentThreadId: rootThreadId,
                relationshipToParent: "subagent",
                rootThreadId,
              },
            }),
          ],
        });

        yield* manager.open({
          threadId: leafThreadId,
          providerSessionId: leafSessionId,
          modelSelection,
          runtimePolicy,
        });

        // Without memory pressure, the normal case equals base: 30 minutes, NOT 5 minutes.
        yield* TestClock.adjust("5 minutes");
        assert.isTrue(yield* manager.isLive(leafSessionId));
        yield* TestClock.adjust("24 minutes");
        yield* TestClock.adjust("59 seconds");
        assert.isTrue(yield* manager.isLive(leafSessionId));
        assert.equal((yield* Ref.get(state)).closeCount, 0);

        yield* TestClock.adjust("1 second");
        assert.isFalse(yield* manager.isLive(leafSessionId));
        assert.equal((yield* Ref.get(state)).closeCount, 1);
      });

      yield* effect.pipe(
        Effect.provide(
          layerTest({
            state,
            capabilities: ExclusiveCapabilities,
            readMemoryPressure: Effect.succeed(null),
          }),
        ),
      );
    }),
);

it.effect(
  "ProviderSessionManagerV2 releases idle leaf subagents early under real memory pressure, oldest-idle first, logged with reason, and stops once pressure clears",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const pressureRef = yield* Ref.make<MemoryPressureReading | null>(null);
      const clearAfterOneRef = yield* Ref.make(false);
      const logs: Array<unknown> = [];
      const captureLogger = Logger.make(({ message }) => {
        logs.push(message);
      });
      const effect = Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const now = yield* DateTime.now;
        const rootThreadId = ThreadId.make("thread-provider-session-manager-pressure-root");
        const olderLeafId = ThreadId.make("thread-provider-session-manager-pressure-older");
        const newerLeafId = ThreadId.make("thread-provider-session-manager-pressure-newer");
        const rootSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId: rootThreadId,
        });
        const olderSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId: olderLeafId,
        });
        const newerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId: newerLeafId,
        });

        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({ idAllocator, threadId: rootThreadId, now }),
            yield* makeThreadCreatedEvent({
              idAllocator,
              threadId: olderLeafId,
              now,
              creationSource: "server",
              lineage: {
                parentThreadId: rootThreadId,
                relationshipToParent: "subagent",
                rootThreadId,
              },
            }),
            yield* makeThreadCreatedEvent({
              idAllocator,
              threadId: newerLeafId,
              now,
              creationSource: "server",
              lineage: {
                parentThreadId: rootThreadId,
                relationshipToParent: "subagent",
                rootThreadId,
              },
            }),
          ],
        });

        yield* manager.open({
          threadId: rootThreadId,
          providerSessionId: rootSessionId,
          modelSelection,
          runtimePolicy,
        });
        yield* manager.open({
          threadId: olderLeafId,
          providerSessionId: olderSessionId,
          modelSelection,
          runtimePolicy,
        });
        yield* TestClock.adjust("1 minute");
        yield* manager.open({
          threadId: newerLeafId,
          providerSessionId: newerSessionId,
          modelSelection,
          runtimePolicy,
        });

        // Advance to t = 7 min (older idle 7m, newer idle 6m) with no pressure: all stay alive.
        yield* TestClock.adjust("6 minutes");
        assert.isTrue(yield* manager.isLive(rootSessionId));
        assert.isTrue(yield* manager.isLive(olderSessionId));
        assert.isTrue(yield* manager.isLive(newerSessionId));

        // Turn on memory pressure that clears after the first release: ONLY oldest-idle leaf releases.
        yield* Ref.set(pressureRef, {
          reason: "memory stall 12.0%, computer has 8.0 GiB free or cache",
        });
        yield* Ref.set(clearAfterOneRef, true);
        yield* TestClock.adjust("30 seconds");

        assert.isFalse(yield* manager.isLive(olderSessionId));
        assert.isTrue(yield* manager.isLive(newerSessionId));
        assert.isTrue(yield* manager.isLive(rootSessionId));
        assert.equal((yield* Ref.get(state)).closeCount, 1);

        // Log records the early release with the pressure reason.
        const releaseLog = logs.find(
          (entry) =>
            JSON.stringify(entry).includes(
              "orchestration-v2.driver-session.memory-pressure-release",
            ) && JSON.stringify(entry).includes("8.0 GiB free or cache"),
        );
        assert.isDefined(releaseLog);

        // Follow-up work on the released leaf reopens cleanly.
        yield* manager.open({
          threadId: olderLeafId,
          providerSessionId: olderSessionId,
          modelSelection,
          runtimePolicy,
        });
        assert.isTrue(yield* manager.isLive(olderSessionId));

        // Sustained pressure now releases newerLeaf (idle > 5 min), while root stays alive until 30 min.
        yield* Ref.set(clearAfterOneRef, false);
        yield* Ref.set(pressureRef, {
          reason: "memory stall 14.0%, box has 2.0 GiB left under its limit",
        });
        yield* TestClock.adjust("30 seconds");
        assert.isFalse(yield* manager.isLive(newerSessionId));
        assert.isTrue(yield* manager.isLive(rootSessionId));
      });

      let reads = 0;
      yield* effect.pipe(
        Effect.provide(
          layerTest({
            state,
            capabilities: ExclusiveCapabilities,
            hasExtraLiveProcesses: () => Effect.succeed(false),
            readMemoryPressure: Effect.gen(function* () {
              const current = yield* Ref.get(pressureRef);
              if (current === null) return null;
              reads += 1;
              if ((yield* Ref.get(clearAfterOneRef)) && reads >= 2) {
                yield* Ref.set(pressureRef, null);
                return null;
              }
              return current;
            }),
          }).pipe(Layer.provideMerge(Logger.layer([captureLogger]))),
        ),
      );
    }),
);

it.effect(
  "ProviderSessionManagerV2 never releases a chat with a live nohup child process early even under memory pressure",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const effect = Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const now = yield* DateTime.now;
        const rootThreadId = ThreadId.make("thread-provider-session-manager-nohup-root");
        const nohupLeafId = ThreadId.make("thread-provider-session-manager-nohup-child");
        const cleanLeafId = ThreadId.make("thread-provider-session-manager-clean-child");
        const nohupSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId: nohupLeafId,
        });
        const cleanSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId: cleanLeafId,
        });

        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({ idAllocator, threadId: rootThreadId, now }),
            yield* makeThreadCreatedEvent({
              idAllocator,
              threadId: nohupLeafId,
              now,
              creationSource: "server",
              lineage: {
                parentThreadId: rootThreadId,
                relationshipToParent: "subagent",
                rootThreadId,
              },
            }),
            yield* makeThreadCreatedEvent({
              idAllocator,
              threadId: cleanLeafId,
              now,
              creationSource: "server",
              lineage: {
                parentThreadId: rootThreadId,
                relationshipToParent: "subagent",
                rootThreadId,
              },
            }),
          ],
        });

        yield* manager.open({
          threadId: nohupLeafId,
          providerSessionId: nohupSessionId,
          modelSelection,
          runtimePolicy,
        });
        yield* manager.open({
          threadId: cleanLeafId,
          providerSessionId: cleanSessionId,
          modelSelection,
          runtimePolicy,
        });

        // Under sustained memory pressure past 5 min: cleanLeaf releases early, nohupLeaf NEVER releases early.
        yield* TestClock.adjust("6 minutes");
        assert.isFalse(yield* manager.isLive(cleanSessionId));
        assert.isTrue(yield* manager.isLive(nohupSessionId));

        yield* TestClock.adjust("23 minutes");
        yield* TestClock.adjust("59 seconds");
        assert.isTrue(yield* manager.isLive(nohupSessionId));

        // Only the normal 30-minute idle timeout releases nohupLeaf.
        yield* TestClock.adjust("1 second");
        assert.isFalse(yield* manager.isLive(nohupSessionId));
      });

      yield* effect.pipe(
        Effect.provide(
          layerTest({
            state,
            capabilities: ExclusiveCapabilities,
            readMemoryPressure: Effect.succeed({
              reason: "memory stall 15.0%, computer has 6.0 GiB free or cache",
            }),
            hasExtraLiveProcesses: (threadId) =>
              Effect.succeed(
                threadId === ThreadId.make("thread-provider-session-manager-nohup-child"),
              ),
          }),
        ),
      );
    }),
);

it.effect(
  "ProviderSessionManagerV2 unloads an idle leaf subagent thread on a shared runtime early only under memory pressure",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const pressureRef = yield* Ref.make<MemoryPressureReading | null>(null);
      const effect = Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const now = yield* DateTime.now;
        const rootThreadId = ThreadId.make("thread-provider-session-manager-shared-root");
        const leafThreadId = ThreadId.make("thread-provider-session-manager-shared-leaf");
        const nohupLeafThreadId = ThreadId.make(
          "thread-provider-session-manager-shared-nohup-leaf",
        );
        const providerSessionId = idAllocator.derive.providerSession({
          providerInstanceId: modelSelection.instanceId,
        });

        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({ idAllocator, threadId: rootThreadId, now }),
            yield* makeThreadCreatedEvent({
              idAllocator,
              threadId: leafThreadId,
              now,
              creationSource: "server",
              lineage: {
                parentThreadId: rootThreadId,
                relationshipToParent: "subagent",
                rootThreadId,
              },
            }),
            yield* makeThreadCreatedEvent({
              idAllocator,
              threadId: nohupLeafThreadId,
              now,
              creationSource: "server",
              lineage: {
                parentThreadId: rootThreadId,
                relationshipToParent: "subagent",
                rootThreadId,
              },
            }),
          ],
        });

        const runtime = yield* manager.open({
          threadId: rootThreadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        yield* manager.open({
          threadId: leafThreadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        yield* manager.open({
          threadId: nohupLeafThreadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });

        const providerThreadOf = (threadId: ThreadId) =>
          makeProviderThread({
            idAllocator,
            threadId,
            providerSessionId,
            now,
            nativeThreadId: `native-${threadId}`,
          });

        const runAndFinish = (threadId: ThreadId) =>
          Effect.scoped(
            Effect.gen(function* () {
              const subscription = yield* Effect.acquireRelease(
                runtime.subscribeEvents!,
                (sub) => sub.close,
              );
              const terminal = yield* subscription.events.pipe(
                Stream.filter(
                  (event) =>
                    event.type === "turn.terminal" &&
                    event.providerThreadId === providerThreadOf(threadId).id,
                ),
                Stream.runHead,
                Effect.forkScoped,
              );
              yield* runtime.resumeThread({
                providerThread: providerThreadOf(threadId),
                threadId,
                modelSelection,
                runtimePolicy,
              });
              const runId = idAllocator.derive.run({ threadId, ordinal: 1 });
              yield* runtime.startTurn({
                appThread: (yield* projectionStore.getThreadProjection(threadId)).thread,
                threadId,
                runId,
                runOrdinal: 1,
                providerTurnOrdinal: 1,
                attemptId: idAllocator.derive.runAttempt({ runId, attemptOrdinal: 1 }),
                rootNodeId: idAllocator.derive.rootNode({ runId }),
                providerThread: providerThreadOf(threadId),
                message: {
                  createdBy: "user",
                  creationSource: "web",
                  messageId: yield* idAllocator.allocate.message({ threadId, ordinal: 1 }),
                  text: "turn",
                  attachments: [],
                },
                modelSelection,
                runtimePolicy,
              });
              const queue = (yield* Ref.get(state)).eventQueues.get(String(providerSessionId))!;
              yield* Queue.offer(queue, {
                type: "turn.terminal",
                driver: CODEX_DRIVER,
                providerThreadId: providerThreadOf(threadId).id,
                providerTurnId: idAllocator.derive.providerTurn({
                  driver: CODEX_DRIVER,
                  nativeTurnId: `native-turn-${threadId}-1`,
                }),
                runOrdinal: 1,
                status: "completed",
                failure: null,
                threadDisposition: "reusable",
              });
              yield* Fiber.join(terminal);
            }),
          );

        yield* runAndFinish(rootThreadId);
        yield* runAndFinish(leafThreadId);
        yield* runAndFinish(nohupLeafThreadId);

        // No pressure at 6 minutes: nothing unloaded early.
        yield* TestClock.adjust("6 minutes");
        assert.deepEqual((yield* Ref.get(state)).unloadedNativeThreadIds, []);

        // Pressure hits: clean leaf unloads early, while root and nohup leaf stay loaded.
        yield* Ref.set(pressureRef, {
          reason: "macOS memory pressure level 2 (warn)",
        });
        yield* TestClock.adjust("30 seconds");
        assert.deepEqual((yield* Ref.get(state)).unloadedNativeThreadIds, [
          `native-${leafThreadId}`,
        ]);
        assert.isTrue(yield* manager.isLive(providerSessionId));

        // At 30 minutes total the shared runtime releases normally.
        yield* TestClock.adjust("24 minutes");
        assert.isFalse(yield* manager.isLive(providerSessionId));
      });

      yield* effect.pipe(
        Effect.provide(
          layerTest({
            state,
            readMemoryPressure: Ref.get(pressureRef),
            hasExtraLiveProcesses: (threadId) =>
              Effect.succeed(
                threadId === ThreadId.make("thread-provider-session-manager-shared-nohup-leaf"),
              ),
          }),
        ),
      );
    }),
);

it.effect(
  "ProviderSessionManagerV2 keeps protected subagents (pending request, working children, background work, non-resumable) alive under memory pressure until 30 minutes",
  () =>
    Effect.gen(function* () {
      const pressure = Effect.succeed<MemoryPressureReading | null>({
        reason: "memory stall 20.0%, computer has 5.0 GiB free or cache",
      });

      // 1. Pending runtime request + working child subagent both stay alive under pressure.
      {
        const state = yield* Ref.make(emptyState);
        yield* Effect.gen(function* () {
          const eventSink = yield* EventSink.EventSinkV2;
          const idAllocator = yield* IdAllocator.IdAllocatorV2;
          const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const now = yield* DateTime.now;
          const rootThreadId = ThreadId.make("thread-provider-session-manager-prot-root");
          const pendingReqThreadId = ThreadId.make("thread-provider-session-manager-prot-req");
          const midThreadId = ThreadId.make("thread-provider-session-manager-prot-mid");
          const reqSessionId = yield* idAllocator.allocate.providerSession({
            providerInstanceId: modelSelection.instanceId,
            threadId: pendingReqThreadId,
          });
          const midSessionId = yield* idAllocator.allocate.providerSession({
            providerInstanceId: modelSelection.instanceId,
            threadId: midThreadId,
          });
          const providerThread = makeProviderThread({
            idAllocator,
            threadId: pendingReqThreadId,
            providerSessionId: reqSessionId,
            now,
          });

          yield* eventSink.write({
            events: [
              yield* makeThreadCreatedEvent({ idAllocator, threadId: rootThreadId, now }),
              yield* makeThreadCreatedEvent({
                idAllocator,
                threadId: pendingReqThreadId,
                now,
                creationSource: "server",
                lineage: {
                  parentThreadId: rootThreadId,
                  relationshipToParent: "subagent",
                  rootThreadId,
                },
              }),
              yield* makeThreadCreatedEvent({
                idAllocator,
                threadId: midThreadId,
                now,
                creationSource: "server",
                lineage: {
                  parentThreadId: rootThreadId,
                  relationshipToParent: "subagent",
                  rootThreadId,
                },
              }),
              {
                id: yield* idAllocator.allocate.event({ threadId: midThreadId }),
                type: "subagent.updated",
                threadId: midThreadId,
                occurredAt: now,
                payload: {
                  id: NodeId.make("node:working-grandchild"),
                  threadId: midThreadId,
                  runId: null,
                  parentNodeId: NodeId.make("node:working-grandchild:parent"),
                  origin: "app_owned",
                  createdBy: "agent",
                  driver: CODEX_DRIVER,
                  providerInstanceId: modelSelection.instanceId,
                  providerThreadId: null,
                  childThreadId: null,
                  nativeTaskRef: null,
                  prompt: "Still working",
                  title: null,
                  model: null,
                  status: "running",
                  result: null,
                  startedAt: now,
                  completedAt: null,
                  updatedAt: now,
                },
              },
            ],
          });
          const pendingRequest = yield* makePendingRuntimeRequestEvents({
            idAllocator,
            threadId: pendingReqThreadId,
            providerSessionId: reqSessionId,
            providerThread,
            now,
          });
          yield* eventSink.write({ events: pendingRequest.events });

          yield* manager.open({
            threadId: pendingReqThreadId,
            providerSessionId: reqSessionId,
            modelSelection,
            runtimePolicy,
          });
          yield* manager.open({
            threadId: midThreadId,
            providerSessionId: midSessionId,
            modelSelection,
            runtimePolicy,
          });

          yield* TestClock.adjust("29 minutes");
          yield* TestClock.adjust("59 seconds");
          assert.isTrue(yield* manager.isLive(reqSessionId));
          assert.isTrue(yield* manager.isLive(midSessionId));
          assert.equal((yield* Ref.get(state)).closeCount, 0);

          yield* TestClock.adjust("1 second");
          assert.isFalse(yield* manager.isLive(reqSessionId));
          assert.isFalse(yield* manager.isLive(midSessionId));
        }).pipe(
          Effect.provide(
            layerTest({
              state,
              capabilities: ExclusiveCapabilities,
              hasExtraLiveProcesses: () => Effect.succeed(false),
              readMemoryPressure: pressure,
            }),
          ),
        );
      }

      // 2. Non-resumable runtime (canResumeAfterRelease: false) stays alive under pressure until 30 minutes.
      {
        const state = yield* Ref.make(emptyState);
        yield* Effect.gen(function* () {
          const eventSink = yield* EventSink.EventSinkV2;
          const idAllocator = yield* IdAllocator.IdAllocatorV2;
          const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const now = yield* DateTime.now;
          const rootThreadId = ThreadId.make("thread-provider-session-manager-nonres-root");
          const leafThreadId = ThreadId.make("thread-provider-session-manager-nonres-leaf");
          const sessionId = yield* idAllocator.allocate.providerSession({
            providerInstanceId: modelSelection.instanceId,
            threadId: leafThreadId,
          });

          yield* eventSink.write({
            events: [
              yield* makeThreadCreatedEvent({ idAllocator, threadId: rootThreadId, now }),
              yield* makeThreadCreatedEvent({
                idAllocator,
                threadId: leafThreadId,
                now,
                creationSource: "server",
                lineage: {
                  parentThreadId: rootThreadId,
                  relationshipToParent: "subagent",
                  rootThreadId,
                },
              }),
            ],
          });

          yield* manager.open({
            threadId: leafThreadId,
            providerSessionId: sessionId,
            modelSelection,
            runtimePolicy,
          });

          yield* TestClock.adjust("29 minutes");
          yield* TestClock.adjust("59 seconds");
          assert.isTrue(yield* manager.isLive(sessionId));
          yield* TestClock.adjust("1 second");
          assert.isFalse(yield* manager.isLive(sessionId));
        }).pipe(
          Effect.provide(
            layerTest({
              state,
              capabilities: ExclusiveCapabilities,
              canResumeAfterRelease: false,
              hasExtraLiveProcesses: () => Effect.succeed(false),
              readMemoryPressure: pressure,
            }),
          ),
        );
      }

      // 3. Provider-reported background work blocks early pressure release until it finishes.
      {
        const state = yield* Ref.make(emptyState);
        const pendingWork = yield* Ref.make(true);
        yield* Effect.gen(function* () {
          const eventSink = yield* EventSink.EventSinkV2;
          const idAllocator = yield* IdAllocator.IdAllocatorV2;
          const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const now = yield* DateTime.now;
          const rootThreadId = ThreadId.make("thread-provider-session-manager-bg-prot-root");
          const leafThreadId = ThreadId.make("thread-provider-session-manager-bg-prot-leaf");
          const sessionId = yield* idAllocator.allocate.providerSession({
            providerInstanceId: modelSelection.instanceId,
            threadId: leafThreadId,
          });

          yield* eventSink.write({
            events: [
              yield* makeThreadCreatedEvent({ idAllocator, threadId: rootThreadId, now }),
              yield* makeThreadCreatedEvent({
                idAllocator,
                threadId: leafThreadId,
                now,
                creationSource: "server",
                lineage: {
                  parentThreadId: rootThreadId,
                  relationshipToParent: "subagent",
                  rootThreadId,
                },
              }),
            ],
          });

          yield* manager.open({
            threadId: leafThreadId,
            providerSessionId: sessionId,
            modelSelection,
            runtimePolicy,
          });

          yield* TestClock.adjust("10 minutes");
          assert.isTrue(yield* manager.isLive(sessionId));

          yield* Ref.set(pendingWork, false);
          yield* TestClock.adjust("30 seconds");
          assert.isFalse(yield* manager.isLive(sessionId));
        }).pipe(
          Effect.provide(
            layerTest({
              state,
              capabilities: ExclusiveCapabilities,
              hasPendingBackgroundWork: Ref.get(pendingWork),
              hasExtraLiveProcesses: () => Effect.succeed(false),
              readMemoryPressure: pressure,
            }),
          ),
        );
      }

      // 4. Missing AgentScope.hasExtraLiveProcesses fails closed (keeps leaf alive under pressure until 30 minutes).
      {
        const state = yield* Ref.make(emptyState);
        yield* Effect.gen(function* () {
          const eventSink = yield* EventSink.EventSinkV2;
          const idAllocator = yield* IdAllocator.IdAllocatorV2;
          const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const now = yield* DateTime.now;
          const rootThreadId = ThreadId.make("thread-provider-session-manager-noscope-root");
          const leafThreadId = ThreadId.make("thread-provider-session-manager-noscope-leaf");
          const sessionId = yield* idAllocator.allocate.providerSession({
            providerInstanceId: modelSelection.instanceId,
            threadId: leafThreadId,
          });
          yield* eventSink.write({
            events: [
              yield* makeThreadCreatedEvent({ idAllocator, threadId: rootThreadId, now }),
              yield* makeThreadCreatedEvent({
                idAllocator,
                threadId: leafThreadId,
                now,
                creationSource: "server",
                lineage: {
                  parentThreadId: rootThreadId,
                  relationshipToParent: "subagent",
                  rootThreadId,
                },
              }),
            ],
          });
          yield* manager.open({
            threadId: leafThreadId,
            providerSessionId: sessionId,
            modelSelection,
            runtimePolicy,
          });
          yield* TestClock.adjust("29 minutes");
          yield* TestClock.adjust("59 seconds");
          assert.isTrue(yield* manager.isLive(sessionId));
          yield* TestClock.adjust("1 second");
          assert.isFalse(yield* manager.isLive(sessionId));
        }).pipe(
          Effect.provide(
            layerTest({
              state,
              capabilities: ExclusiveCapabilities,
              readMemoryPressure: pressure,
            }),
          ),
        );
      }
    }),
);

const NO_MAC = "00:00:00:00:00:00";
it.effect.each<{
  readonly outcome: string;
  readonly address: string | undefined;
  readonly up?: Readonly<Record<string, string>>;
  readonly reopens?: boolean;
  readonly shared?: boolean;
  readonly unmarked?: boolean;
  readonly wakingUp?: boolean;
  readonly working?: boolean;
  readonly hidden?: boolean;
}>([
  { outcome: "reopens an idle session", address: "192.168.7.5", reopens: true },
  {
    outcome: "reopens an idle session behind a new VPN",
    address: "10.9.0.2",
    up: { "10.0.1.2": "aa:00:00:00:00:01", "10.9.0.2": NO_MAC },
    reopens: true,
  },
  {
    outcome: "keeps a session whose network is still up",
    address: "10.0.1.3",
    up: { "10.0.1.2": "aa:00:00:00:00:01", "10.0.1.3": "aa:00:00:00:00:02" },
  },
  { outcome: "keeps a session not marked for this", address: "192.168.7.5", unmarked: true },
  { outcome: "keeps a session while offline", address: undefined },
  { outcome: "keeps a session in a sandbox", address: "192.168.7.5", hidden: true },
  { outcome: "keeps a session that just woke up", address: "192.168.7.5", wakingUp: true },
  {
    outcome: "keeps a shared thread that still works",
    address: "192.168.7.5",
    shared: true,
    working: true,
  },
  { outcome: "unloads its own thread from a shared one", address: "192.168.7.5", shared: true },
])("after a network change the next turn $outcome", (row) =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const address = yield* Ref.make<string | undefined>("10.0.1.2");
    yield* Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const now = yield* DateTime.now;
      const providerSessionId = idAllocator.derive.providerSession({
        providerInstanceId: modelSelection.instanceId,
      });
      const start = Effect.fnUntraced(function* (nativeThreadId: string) {
        const threadId = ThreadId.make(`thread-provider-session-manager-${nativeThreadId}`);
        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });
        const open = manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });
        const runtime = yield* open;
        const providerThread = makeProviderThread({
          idAllocator,
          threadId,
          providerSessionId,
          now,
          nativeThreadId,
        });
        yield* runtime.resumeThread({ providerThread });
        return { open, runtime, providerThread };
      });
      const idle = yield* start("idle");
      const nextTurns = Effect.gen(function* () {
        if (!row.reopens) assert.strictEqual(yield* idle.open, idle.runtime);
        yield* Ref.set(address, row.address);
        assert.equal((yield* idle.open) !== idle.runtime, row.reopens === true);
      });
      if (row.shared) {
        const busy = yield* start("busy");
        yield* manager.holdForTurnStart(
          { providerSessionId, providerThreadId: busy.providerThread.id, runOrdinal: 1 },
          nextTurns,
        );
      } else {
        yield* nextTurns;
      }
      const { unloadedNativeThreadIds } = yield* Ref.get(state);
      assert.deepEqual(unloadedNativeThreadIds, row.shared && !row.working ? ["idle"] : []);
    }).pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 60_000,
          ...(!row.shared && { capabilities: ExclusiveCapabilities }),
          ...(!row.unmarked && { releaseOnNetworkChange: Effect.succeed(!row.wakingUp) }),
          ...(row.working && { hasPendingBackgroundWorkForThread: Effect.succeed(true) }),
        }),
      ),
      Effect.provideService(HostProcess.InternetAddress, Ref.get(address)),
      Effect.provideService(HostProcess.NetworkInterfaces, () => {
        if (row.hidden) throw new Error("Unknown system error 97");
        return {
          up: Object.entries(row.up ?? { [row.address ?? ""]: "aa:00:00:00:00:03" }).map(
            ([ip, mac]) => ({
              address: ip,
              mac,
              netmask: "255.255.255.0",
              family: "IPv4" as const,
              internal: false,
              cidr: null,
            }),
          ),
        };
      }),
    );
  }),
);

it.effect(
  "a program updated from outside is started anew, but never under work or another thread's start",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const replaced = yield* Ref.make(false);
      const working = yield* Ref.make(false);
      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const now = yield* DateTime.now;
        const providerSessionId = idAllocator.derive.providerSession({
          providerInstanceId: modelSelection.instanceId,
        });
        const thread = Effect.fnUntraced(function* (name: string) {
          const threadId = ThreadId.make(`thread-provider-session-manager-${name}`);
          yield* eventSink.write({
            events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
          });
          return manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });
        });
        const first = yield* thread("first");
        const second = yield* thread("second");
        const original = yield* first;
        assert.strictEqual(yield* first, original);

        yield* Ref.set(replaced, true);
        yield* Ref.set(working, true);
        assert.strictEqual(yield* first, original);
        yield* Ref.set(working, false);
        const reopened = yield* first;
        assert.notStrictEqual(reopened, original);

        yield* Ref.set(replaced, false);
        assert.strictEqual(yield* second, reopened);
        yield* Ref.set(replaced, true);
        // The second thread's turn is about to begin on this process.
        assert.strictEqual(yield* first, reopened);
        yield* manager.holdForTurnStart(
          {
            providerSessionId,
            providerThreadId: ProviderThreadId.make("provider-thread-second"),
            runOrdinal: 1,
          },
          TestClock.adjust("61 seconds").pipe(
            Effect.andThen(first),
            Effect.tap((held) => Effect.sync(() => assert.strictEqual(held, reopened))),
          ),
        );
        yield* TestClock.adjust("61 seconds");
        assert.notStrictEqual(yield* first, reopened);
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 600_000,
            programReplaced: Ref.get(replaced),
            hasPendingBackgroundWork: Ref.get(working),
          }),
        ),
      );
    }),
);

// The credential of SSHCode's own agent tools lives exactly as long as the sessions that use it.
const toolCredentials = Effect.gen(function* () {
  const eventSink = yield* EventSink.EventSinkV2;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const registry = yield* McpSessionRegistry.McpSessionRegistry;
  const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
  const now = yield* DateTime.now;
  const thread = Effect.fnUntraced(function* (name: string) {
    const threadId = ThreadId.make(`thread-tool-credential-${name}`);
    yield* eventSink.write({
      events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
    });
    return threadId;
  });
  const providerThread = (threadId: ThreadId, providerSessionId: ProviderSessionId) =>
    makeProviderThread({
      idAllocator,
      threadId,
      providerSessionId,
      now,
      nativeThreadId: `native-${threadId}`,
    });
  const open = (threadId: ThreadId, providerSessionId: ProviderSessionId) =>
    manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });
  return {
    manager,
    thread,
    session: (name: string) => ProviderSessionId.make(`provider-session:tool-credential-${name}`),
    providerThread,
    open,
    /** Another chat, whose turn keeps the shared process going. */
    workingThread: Effect.fnUntraced(function* (providerSessionId: ProviderSessionId) {
      const threadId = yield* thread("working");
      const native = providerThread(threadId, providerSessionId);
      const runtime = yield* open(threadId, providerSessionId);
      yield* runtime.resumeThread({ threadId, providerThread: native });
      yield* manager
        .holdForTurnStart(
          { providerSessionId, providerThreadId: native.id, runOrdinal: 1 },
          Effect.never,
        )
        .pipe(Effect.forkScoped({ startImmediately: true }));
      return threadId;
    }),
    token: (threadId: ThreadId) =>
      mcpSessions
        .read(threadId)
        .pipe(Effect.map((config) => config?.authorizationHeader.replace(/^Bearer /, "") ?? "")),
    works: (token: string) =>
      registry.resolve(token).pipe(Effect.map((scope) => scope !== undefined)),
  };
});

it.effect("deleting an account ends its working chats only after the save succeeds", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const settingsLayer = ServerSettings.layer.pipe(
      Layer.provide(ServerSecretStore.layer),
      Layer.provide(Layer.fresh(SqlitePersistence.layerMemory)),
      Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "account-removal-" })),
      Layer.provide(NodeServices.layer),
    );
    yield* Effect.gen(function* () {
      const { manager, session, workingThread } = yield* toolCredentials;
      const settings = yield* ServerSettings.ServerSettingsService;
      const instanceId = modelSelection.instanceId;
      const instance = { driver: ProviderDriverKind.make("codex") };
      const options = {
        expectedModelRankings: undefined,
        onRemoved: manager.closeInstance,
      };
      yield* settings.updateProviderInstance({ operation: "upsert", instanceId, instance });
      const running = session("removed");
      yield* workingThread(running);
      yield* settings.updateProviderInstance(
        { operation: "upsert", instanceId, instance: { ...instance, displayName: "Work" } },
        {},
        options,
      );
      assert.isTrue(yield* manager.isLive(running));
      yield* settings
        .updateProviderInstance(
          { operation: "remove", instanceId },
          { modelRankings: (yield* settings.getSettings).modelRankings },
          options,
        )
        .pipe(Effect.flip);
      assert.isTrue(yield* manager.isLive(running));
      yield* settings.updateProviderInstance(
        { operation: "remove", instanceId: ProviderInstanceId.make("absent") },
        {},
        options,
      );
      assert.isTrue(yield* manager.isLive(running));
      yield* settings.updateProviderInstance({ operation: "remove", instanceId }, {}, options);
      assert.isFalse(yield* manager.isLive(running));
    }).pipe(Effect.provide(Layer.merge(layerTest({ state }), settingsLayer)));
  }),
);

/** A chat's next turn, which goes on until the program reports its end. */
const startToolTurn = (
  runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime,
  threadId: ThreadId,
  providerThread: OrchestrationV2ProviderThread,
) =>
  Effect.gen(function* () {
    const idAllocator = yield* IdAllocator.IdAllocatorV2;
    const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
    const runId = idAllocator.derive.run({ threadId, ordinal: 1 });
    yield* runtime.startTurn({
      appThread: (yield* projectionStore.getThreadProjection(threadId)).thread,
      threadId,
      runId,
      runOrdinal: 1,
      providerTurnOrdinal: 1,
      attemptId: idAllocator.derive.runAttempt({ runId, attemptOrdinal: 1 }),
      rootNodeId: idAllocator.derive.rootNode({ runId }),
      providerThread,
      message: {
        createdBy: "user",
        creationSource: "web",
        messageId: yield* idAllocator.allocate.message({ threadId, ordinal: 1 }),
        text: "hello",
        attachments: [],
      },
      modelSelection,
      runtimePolicy,
    });
  });

it.effect("ProviderSessionManagerV2 keeps a quiet chat's tools for as long as its session", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    yield* Effect.gen(function* () {
      const { manager, thread, session, open, token, works, providerThread } =
        yield* toolCredentials;
      const shared = session("shared");
      const working = yield* thread("working");
      const quiet = yield* thread("quiet");
      for (const threadId of [working, quiet]) {
        const runtime = yield* open(threadId, shared);
        yield* runtime.resumeThread({ threadId, providerThread: providerThread(threadId, shared) });
      }
      const [workingToken, quietToken] = [yield* token(working), yield* token(quiet)];

      // One chat works for three days without a tool call, on the process both chats share. The
      // other one waits for a command as long.
      const turn = yield* Deferred.make<void>();
      const running = yield* manager
        .holdForTurnStart(
          {
            providerSessionId: shared,
            providerThreadId: providerThread(working, shared).id,
            runOrdinal: 1,
          },
          Deferred.await(turn),
        )
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust("3 days");
      assert.isTrue(yield* works(workingToken));
      // The other chat's next turn finds its tools too.
      yield* open(quiet, shared);
      assert.strictEqual(yield* token(quiet), quietToken);
      assert.isTrue(yield* works(quietToken));

      yield* Deferred.succeed(turn, undefined);
      yield* Fiber.join(running);
      yield* manager.close(shared);
      assert.isFalse(yield* works(workingToken));
      assert.isFalse(yield* works(quietToken));
    }).pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 60_000,
          hasPendingBackgroundWorkForThread: Effect.succeed(true),
        }),
      ),
    );
  }),
);

it.effect("ProviderSessionManagerV2 revokes a reused credential when its new session fails", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const hold = yield* Ref.make(false);
    const starting = yield* Deferred.make<void>();
    yield* Effect.gen(function* () {
      const { manager, thread, session, open, token, works } = yield* toolCredentials;
      const threadId = yield* thread("reused");
      yield* open(threadId, session("old"));
      const reused = yield* token(threadId);
      yield* Ref.set(hold, true);
      const opening = yield* open(threadId, session("new")).pipe(Effect.forkChild);
      yield* Deferred.await(starting);
      // The old session ends while the new one is starting with its credential.
      yield* manager.close(session("old"));
      assert.isTrue(yield* works(reused));
      yield* Fiber.interrupt(opening);
      assert.isFalse(yield* works(reused));
      assert.strictEqual(yield* token(threadId), "");
    }).pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 60_000,
          beforeOpen: () =>
            Ref.get(hold).pipe(
              Effect.flatMap((held) =>
                held
                  ? Deferred.succeed(starting, undefined).pipe(Effect.andThen(Effect.never))
                  : Effect.void,
              ),
            ),
        }),
      ),
    );
  }),
);

it.effect(
  "ProviderSessionManagerV2 revokes a deleted chat's tools before it waits for a turn",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const interrupting = yield* Deferred.make<void>();
      yield* Effect.gen(function* () {
        const { manager, thread, session, open, token, works, providerThread } =
          yield* toolCredentials;
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const now = yield* DateTime.now;
        const shared = session("shared");
        const threadId = yield* thread("deleted");
        yield* open(threadId, shared);
        const deleted = yield* token(threadId);
        const native = providerThread(threadId, shared);
        yield* eventSink.write({
          events: [
            {
              id: yield* idAllocator.allocate.event({ threadId }),
              type: "provider-thread.updated",
              threadId,
              driver: CODEX_DRIVER,
              providerInstanceId: modelSelection.instanceId,
              occurredAt: now,
              payload: native,
            },
            {
              id: yield* idAllocator.allocate.event({ threadId }),
              type: "provider-turn.updated",
              threadId,
              driver: CODEX_DRIVER,
              providerInstanceId: modelSelection.instanceId,
              occurredAt: now,
              payload: {
                id: idAllocator.derive.providerTurn({
                  driver: CODEX_DRIVER,
                  nativeTurnId: "turn-tool-credential",
                }),
                providerThreadId: native.id,
                nodeId: idAllocator.derive.rootNode({
                  runId: idAllocator.derive.run({ threadId, ordinal: 1 }),
                }),
                runAttemptId: null,
                nativeTurnRef: null,
                ordinal: 1,
                status: "running",
                startedAt: now,
                completedAt: null,
              },
            },
          ],
        });
        // The program never answers the interrupt.
        yield* manager
          .detach({ providerSessionId: shared, threadId, revokeMcpCredential: true })
          .pipe(Effect.forkScoped);
        yield* Deferred.await(interrupting);
        assert.isFalse(yield* works(deleted));
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 60_000,
            interruptTurn: Deferred.succeed(interrupting, undefined).pipe(
              Effect.andThen(Effect.never),
            ),
          }),
        ),
      );
    }).pipe(Effect.scoped),
);

it.effect(
  "ProviderSessionManagerV2 revokes a stopped session's tools though its program never ends",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const closing = yield* Deferred.make<void>();
      yield* Effect.gen(function* () {
        const { manager, thread, session, open, token, works } = yield* toolCredentials;
        const threadId = yield* thread("wedged");
        yield* open(threadId, session("wedged"));
        const wedged = yield* token(threadId);
        const stopping = yield* manager.close(session("wedged")).pipe(Effect.forkChild);
        yield* Deferred.await(closing);
        yield* TestClock.adjust("30 seconds");
        yield* Fiber.join(stopping);
        assert.isFalse(yield* works(wedged));
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 60_000,
            hangSessionScopeClose: true,
            scopeCloseReached: closing,
          }),
        ),
      );
    }),
);

it.effect("ProviderSessionManagerV2 ends a settled chat's tools though its process goes on", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const working = yield* Ref.make(false);
    const unload = yield* Ref.make<Effect.Effect<void>>(Effect.void);
    yield* Effect.gen(function* () {
      const { manager, thread, session, open, token, works, providerThread } =
        yield* toolCredentials;
      const shared = session("shared");
      const other = yield* thread("other");
      const settled = yield* thread("settled");
      yield* open(other, shared);
      const runtime = yield* open(settled, shared);
      const resume = runtime.resumeThread({
        threadId: settled,
        providerThread: providerThread(settled, shared),
      });
      const detach = manager.detach({ providerSessionId: shared, threadId: settled });

      // Kept while a command or subagent of the chat goes on with it, or it could not be unloaded.
      yield* resume;
      const first = yield* token(settled);
      yield* Ref.set(working, true);
      yield* detach;
      assert.isTrue(yield* works(first));
      yield* Ref.set(working, false);
      yield* resume;
      assert.strictEqual(yield* token(settled), first);
      yield* Ref.set(unload, Effect.die("not unloaded"));
      yield* detach;
      assert.isTrue(yield* works(first));
      yield* Ref.set(unload, Effect.void);

      yield* resume;
      yield* detach;
      assert.isFalse(yield* works(first));
      assert.isTrue(yield* works(yield* token(other)));

      // Back on the same process, it gets new ones.
      yield* resume;
      const second = yield* token(settled);
      assert.notStrictEqual(second, first);
      assert.isTrue(yield* works(second));
      yield* manager.close(shared);
      assert.isFalse(yield* works(second));
    }).pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 60_000,
          hasPendingBackgroundWorkForThread: Ref.get(working),
          beforeUnload: Effect.flatten(Ref.get(unload)),
        }),
      ),
    );
  }),
);

// A fiber normally gives way only every 2,048 steps, or when it waits. This makes it do so after
// each one: 3 is the least that still gets anywhere.
const stepByStep = Effect.provideService(Scheduler.MaxOpsBeforeYield, 3);

it.effect("ProviderSessionManagerV2 gives a new session its tools while the old one ends", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    yield* Effect.gen(function* () {
      const { manager, thread, session, open, token, works } = yield* toolCredentials;
      // The new session starts at each step after the old one's token is gone, and overtakes it.
      let steps = 0;
      for (let ending = true; ending; steps += 1) {
        const threadId = yield* thread(`replaced-${steps}`);
        const [old, replacement] = [session(`old-${steps}`), session(`new-${steps}`)];
        yield* open(threadId, old);
        const oldToken = yield* token(threadId);
        const closing = yield* manager
          .close(old)
          .pipe(stepByStep, Effect.forkChild({ startImmediately: true }));
        while (yield* works(oldToken)) yield* Effect.yieldNow;
        for (let step = 0; step < steps; step += 1) yield* Effect.yieldNow;
        ending = closing.pollUnsafe() === undefined;
        yield* open(threadId, replacement);
        yield* Fiber.join(closing);
        const current = yield* token(threadId);
        assert.isTrue(yield* works(current), `after ${steps} steps`);
        if (current !== oldToken) assert.isFalse(yield* works(oldToken), `after ${steps} steps`);
        yield* manager.close(replacement);
        assert.isFalse(yield* works(current), `after ${steps} steps`);
      }
      assert.isAbove(steps, 5);
    }).pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 60_000,
          capabilities: ExclusiveCapabilities,
        }),
      ),
      // Each yield still gives the other fiber a turn. Use microtasks for these
      // steps so a busy host needn't schedule a million separate event-loop turns.
      Effect.provideService(Scheduler.Scheduler, new Scheduler.MixedScheduler("sync")),
    );
  }),
);

it.effect("ProviderSessionManagerV2 leaves a live session its tools when another one starts", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const settings = yield* ServerSettings.ServerSettingsService.pipe(
      Effect.provide(ServerSettings.layerTest()),
    );
    const mcpConfigs = yield* Ref.make<
      ReadonlyArray<McpProviderSession.McpProviderSessionConfig | undefined>
    >([]);
    const duringOpen = yield* Ref.make<Effect.Effect<void>>(Effect.void);
    yield* Effect.gen(function* () {
      const { manager, thread, session, open, token, works } = yield* toolCredentials;
      const threadId = yield* thread("two-sessions");
      const [first, second] = [session("first"), session("second")];
      yield* open(threadId, first);
      const firstToken = yield* token(threadId);

      // The chat's settings changed, so the second session cannot use the first one's token.
      yield* settings.updateSettings({ enableAgentBrowserAccess: false });
      yield* Ref.set(duringOpen, Effect.die("not started"));
      assert.isTrue(Exit.isFailure(yield* Effect.exit(open(threadId, second))));
      assert.isTrue(yield* works(firstToken));
      // The first session's next turn reads its own tools again.
      yield* open(threadId, first);
      assert.strictEqual(yield* token(threadId), firstToken);

      // Nor does a turn of the first session get in the way of the second one's start.
      yield* Ref.set(duringOpen, open(threadId, first).pipe(Effect.asVoid, Effect.orDie));
      yield* open(threadId, second);
      const secondToken = yield* token(threadId);
      assert.strictEqual(
        (yield* Ref.get(mcpConfigs)).at(-1)?.authorizationHeader,
        `Bearer ${secondToken}`,
      );
      assert.notStrictEqual(secondToken, firstToken);
      assert.isTrue(yield* works(firstToken));
      assert.isTrue(yield* works(secondToken));
      yield* open(threadId, first);
      assert.strictEqual(yield* token(threadId), firstToken);

      yield* manager.close(first);
      assert.isFalse(yield* works(firstToken));
      assert.isTrue(yield* works(secondToken));
      yield* open(threadId, second);
      assert.strictEqual(yield* token(threadId), secondToken);
      yield* manager.close(second);
      assert.isFalse(yield* works(secondToken));
      assert.strictEqual(yield* token(threadId), "");
    }).pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 60_000,
          capabilities: ExclusiveCapabilities,
          serverSettingsLayer: Layer.succeed(ServerSettings.ServerSettingsService, settings),
          mcpConfigs,
          beforeOpen: () => Effect.flatten(Ref.get(duringOpen)),
        }),
      ),
    );
  }),
);

it.effect(
  "ProviderSessionManagerV2 runs a session's turns with its own tools while another one starts",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const settings = yield* ServerSettings.ServerSettingsService.pipe(
        Effect.provide(ServerSettings.layerTest()),
      );
      const mcpConfigs = yield* Ref.make<
        ReadonlyArray<McpProviderSession.McpProviderSessionConfig | undefined>
      >([]);
      const duringOpen = yield* Ref.make<Effect.Effect<void>>(Effect.void);
      /** What the program gets when it reads its tools at the start of a turn, as Claude does. */
      const inTurn = yield* Ref.make<Effect.Effect<void>>(Effect.void);
      yield* Effect.gen(function* () {
        const { manager, thread, session, open, token, works, providerThread } =
          yield* toolCredentials;
        const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
        const threadId = yield* thread("turn-during-start");
        const [first, second] = [session("first"), session("second")];
        const runtime = yield* open(threadId, first);
        const firstToken = yield* token(threadId);
        const read: Array<string | undefined> = [];
        yield* Ref.set(
          inTurn,
          mcpSessions
            .read(threadId)
            .pipe(Effect.map((config) => void read.push(config?.authorizationHeader))),
        );
        const context = yield* Effect.context<
          IdAllocator.IdAllocatorV2 | ProjectionStore.ProjectionStoreV2
        >();
        const turn = startToolTurn(runtime, threadId, providerThread(threadId, first)).pipe(
          Effect.provideContext(context),
          Effect.orDie,
        );

        // The chat's settings changed, so the second session gets a token of its own.
        yield* settings.updateSettings({ enableAgentBrowserAccess: false });
        yield* Ref.set(duringOpen, turn.pipe(Effect.andThen(Effect.die("not started"))));
        assert.isTrue(Exit.isFailure(yield* Effect.exit(open(threadId, second))));
        assert.deepEqual(read, [`Bearer ${firstToken}`]);
        assert.isTrue(yield* works(firstToken));

        // The second one still starts with its own, though the first one just ran.
        yield* Ref.set(duringOpen, turn);
        yield* open(threadId, second);
        const secondHeader = (yield* Ref.get(mcpConfigs)).at(-1)?.authorizationHeader;
        assert.deepEqual(read, [`Bearer ${firstToken}`, `Bearer ${firstToken}`]);
        assert.notStrictEqual(secondHeader, `Bearer ${firstToken}`);
        assert.isTrue(yield* works(secondHeader!.replace(/^Bearer /, "")));
        yield* manager.close(second);
        yield* turn;
        assert.strictEqual(read.at(-1), `Bearer ${firstToken}`);
        assert.isTrue(yield* works(firstToken));
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 60_000,
            capabilities: ExclusiveCapabilities,
            serverSettingsLayer: Layer.succeed(ServerSettings.ServerSettingsService, settings),
            mcpConfigs,
            beforeOpen: () => Effect.flatten(Ref.get(duringOpen)),
            startTurn: Effect.flatten(Ref.get(inTurn)),
          }),
        ),
      );
    }),
);

it.effect("ProviderSessionManagerV2 replaces a chat's token when its settings changed", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const settings = yield* ServerSettings.ServerSettingsService.pipe(
      Effect.provide(ServerSettings.layerTest()),
    );
    yield* Effect.gen(function* () {
      const { manager, thread, session, open, token, works } = yield* toolCredentials;
      const shared = session("shared");
      const threadId = yield* thread("changed");
      yield* open(threadId, shared);
      const withBrowser = yield* token(threadId);
      yield* manager.detach({ providerSessionId: shared, threadId });
      yield* settings.updateSettings({ enableAgentBrowserAccess: false });
      yield* open(threadId, shared);
      const withoutBrowser = yield* token(threadId);
      assert.isTrue(yield* works(withoutBrowser));
      assert.isFalse(yield* works(withBrowser));
      yield* manager.close(shared);
      assert.isFalse(yield* works(withoutBrowser));
    }).pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 60_000,
          serverSettingsLayer: Layer.succeed(ServerSettings.ServerSettingsService, settings),
        }),
      ),
    );
  }),
);

it.effect("ProviderSessionManagerV2 gives a session that has no tools none of another one", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const runtimeOverrides: Partial<ProviderAdapter.ProviderAdapterV2SessionRuntime> = {};
    yield* Effect.gen(function* () {
      const { manager, thread, session, open, token, providerThread } = yield* toolCredentials;
      const threadId = yield* thread("twice");
      const seen: Array<string> = [];
      Object.assign(runtimeOverrides, {
        rollbackThread: (input) =>
          token(threadId).pipe(
            Effect.map((current) => {
              seen.push(current);
              return { providerThread: input.providerThread, messages: [], runtimeRequests: [] };
            }),
          ),
      } satisfies Partial<ProviderAdapter.ProviderAdapterV2SessionRuntime>);
      const undo = (runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime) =>
        runtime.rollbackThread({
          modelSelection,
          runtimePolicy,
          providerThread: providerThread(threadId, runtime.providerSessionId),
          target: {
            type: "thread_start",
            checkpointId: CheckpointId.make("checkpoint:tool-credential"),
            appRunOrdinal: 0,
          },
          providerThreadTurns: [],
        });
      const ended = yield* open(threadId, session("ended"));
      yield* manager.close(session("ended"));
      const next = yield* open(threadId, session("next"));
      yield* undo(next);
      yield* undo(ended);
      assert.notStrictEqual(yield* token(threadId), "");
      assert.deepEqual(seen, [yield* token(threadId), ""]);
    }).pipe(
      Effect.provide(
        layerTest({ state, capabilities: ExclusiveCapabilities, runtime: runtimeOverrides }),
      ),
    );
  }),
);

/** Every token given out from now on. */
const recordTokens = Effect.gen(function* () {
  const registry = yield* McpSessionRegistry.McpSessionRegistry;
  const { issue } = registry;
  const tokens: Array<string> = [];
  Object.assign(registry, {
    issue: (request: McpSessionRegistry.McpCredentialRequest) =>
      issue(request).pipe(
        Effect.tap(({ config }) =>
          Effect.sync(() => tokens.push(config.authorizationHeader.replace(/^Bearer /, ""))),
        ),
      ),
  });
  return tokens;
});

it.effect.each([
  ["release", "closes"],
  ["release", "is saved"],
  ["close", "closes"],
  ["close", "is saved"],
  ["closeInstance", "closes"],
] as const)(
  "ProviderSessionManagerV2 %s waits while an earlier release of the session still %s",
  ([method, phase]) =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const reached = yield* Deferred.make<void>();
      const goOn = yield* Deferred.make<void>();
      yield* Effect.gen(function* () {
        const { manager, thread, session, open, token, works } = yield* toolCredentials;
        const threadId = yield* thread("stopped");
        const providerSessionId = session("stopped");
        yield* open(threadId, providerSessionId);
        const used = yield* token(threadId);
        const earlier = yield* manager
          .release({ providerSessionId, reason: "manual_shutdown" })
          .pipe(Effect.forkScoped);
        yield* Deferred.await(reached);
        assert.isFalse(yield* manager.isLive(providerSessionId));
        // The program has its tools until it is closed, and not a step longer.
        assert.strictEqual(yield* works(used), phase === "closes");
        const later = yield* (
          method === "release"
            ? manager.release({ providerSessionId, reason: "manual_shutdown" })
            : method === "close"
              ? manager.close(providerSessionId)
              : manager.closeInstance(modelSelection.instanceId)
        ).pipe(Effect.forkScoped({ startImmediately: true }));
        for (let step = 0; step < 200; step += 1) yield* Effect.yieldNow;
        assert.isUndefined(later.pollUnsafe());
        yield* Deferred.succeed(goOn, undefined);
        yield* Fiber.join(later);
        assert.isFalse(yield* works(used));
        yield* Fiber.join(earlier);
        // Nothing is left to wait for.
        yield* manager.closeInstance(modelSelection.instanceId);
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 60_000,
            ...(phase === "closes"
              ? { hangSessionScopeClose: true, scopeCloseReached: reached, scopeCloseGate: goOn }
              : { pauseReleaseStatusWrite: { paused: reached, resume: goOn } }),
          }),
        ),
      );
    }).pipe(Effect.scoped),
);

/** What archiving, restoring or deleting a chat saves before its programs hear of it. */
const saveChatAs = Effect.fnUntraced(function* (
  threadId: ThreadId,
  type: "thread.archived" | "thread.unarchived" | "thread.deleted",
) {
  const eventSink = yield* EventSink.EventSinkV2;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
  const chat = yield* projectionStore.getThread(threadId);
  const now = yield* DateTime.now;
  yield* eventSink.write({
    events: [
      {
        id: yield* idAllocator.allocate.event({ threadId }),
        type,
        threadId,
        occurredAt: now,
        payload: {
          ...chat,
          archivedAt: type === "thread.archived" ? now : null,
          deletedAt: type === "thread.deleted" ? now : null,
        },
      },
    ],
  });
});

it.effect.each([
  ["joins a shared program", CodexCapabilities],
  ["starts a program", ExclusiveCapabilities],
] as const)(
  "ProviderSessionManagerV2 leaves an archived chat no tools at any step while it %s",
  ([, capabilities]) =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      yield* Effect.gen(function* () {
        const { manager, thread, session, open, token, works, providerThread, workingThread } =
          yield* toolCredentials;
        const tokens = yield* recordTokens;
        const shared = session("shared");
        if (capabilities === CodexCapabilities) yield* workingThread(shared);
        // Before that it has not begun, so it opens a chat that is archived already.
        let steps = 5;
        for (let opening = true; opening; steps += 1) {
          const threadId = yield* thread(`archived-${steps}`);
          const providerSessionId =
            capabilities === CodexCapabilities ? shared : session(`own-${steps}`);
          if (capabilities === CodexCapabilities && steps % 2 === 0) {
            // It was here before, and lost its tools when it was idle.
            const runtime = yield* open(threadId, shared);
            const native = providerThread(threadId, shared);
            yield* runtime.resumeThread({ threadId, providerThread: native });
            yield* TestClock.adjust("61 seconds");
            yield* Effect.yieldNow;
          }
          tokens.length = 0;
          const start = yield* open(threadId, providerSessionId).pipe(
            stepByStep,
            Effect.exit,
            Effect.forkChild({ startImmediately: true }),
          );
          for (let step = 0; step < steps; step += 1) yield* Effect.yieldNow;
          opening = start.pollUnsafe() === undefined;
          yield* saveChatAs(threadId, "thread.archived");
          yield* manager.detach({ providerSessionId, threadId, revokeMcpCredential: true });
          const { startCount, closeCount } = yield* Ref.get(state);
          // Only the shared program goes on, for the chat that works there.
          const running = capabilities === CodexCapabilities ? 1 : 0;
          assert.strictEqual(startCount - closeCount, running, `after ${steps} steps`);
          yield* Fiber.join(start);
          assert.strictEqual((yield* Ref.get(state)).startCount, startCount);
          for (const issued of tokens) {
            assert.isFalse(yield* works(issued), `after ${steps} steps`);
          }
          assert.isFalse(yield* works(yield* token(threadId)), `after ${steps} steps`);
        }
        assert.isAbove(steps, 50);
      }).pipe(
        Effect.provide(
          layerTest({ state, idleTimeoutMs: 60_000, capabilities, spawnBeforeOpen: true }),
        ),
      );
    }).pipe(Effect.scoped),
);

it.effect.each(["thread.archived", "thread.deleted"] as const)(
  "ProviderSessionManagerV2 gives a chat that is gone no tools when it is opened late (%s)",
  (type) =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      yield* Effect.gen(function* () {
        const { thread, session, open, token, workingThread } = yield* toolCredentials;
        const tokens = yield* recordTokens;
        yield* workingThread(session("shared"));
        const threadId = yield* thread("gone");
        tokens.length = 0;
        yield* saveChatAs(threadId, type);
        // A late open cannot join the shared program or start its own without tools.
        const shared = yield* Effect.exit(open(threadId, session("shared")));
        const own = yield* Effect.exit(open(threadId, session("own")));
        assert.deepEqual(tokens, []);
        assert.strictEqual(yield* token(threadId), "");
        assert.strictEqual((yield* Ref.get(state)).startCount, 1, "only the other chat started");
        assert.isTrue(Exit.isFailure(shared));
        assert.isTrue(Exit.isFailure(own));
        if (type === "thread.deleted") return;
        yield* saveChatAs(threadId, "thread.unarchived");
        yield* open(threadId, session("shared"));
        yield* open(threadId, session("own"));
        assert.strictEqual((yield* Ref.get(state)).startCount, 2);
        assert.lengthOf(tokens, 1);
        assert.notStrictEqual(yield* token(threadId), "");
      }).pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 60_000 })));
    }).pipe(Effect.scoped),
);

it.effect("ProviderSessionManagerV2 signs out once every program that was starting is gone", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const starting = yield* Deferred.make<void>();
    const closing = yield* Deferred.make<void>();
    yield* Effect.gen(function* () {
      const { manager, thread, session, open, works } = yield* toolCredentials;
      const tokens = yield* recordTokens;
      const shared = session("shared");
      const [first, second] = [yield* thread("first"), yield* thread("second")];
      const start = yield* open(first, shared).pipe(Effect.exit, Effect.forkScoped);
      yield* Deferred.await(starting);
      // Another chat of the account waits for the same program.
      const waiting = yield* open(second, shared).pipe(
        Effect.exit,
        Effect.forkScoped({ startImmediately: true }),
      );
      const signOut = yield* manager
        .closeInstance(modelSelection.instanceId)
        .pipe(Effect.forkScoped({ startImmediately: true }));
      for (let step = 0; step < 200; step += 1) yield* Effect.yieldNow;
      assert.isUndefined(signOut.pollUnsafe(), "a program is still running");
      assert.lengthOf(tokens, 1);
      assert.isFalse(yield* works(tokens[0]!));
      yield* Deferred.succeed(closing, undefined);
      yield* Fiber.join(signOut);
      assert.strictEqual((yield* Ref.get(state)).closeCount, 1);
      assert.isTrue(Exit.isFailure(yield* Fiber.join(start)));
      assert.isTrue(Exit.isFailure(yield* Fiber.join(waiting)));
      assert.isFalse(yield* manager.isLive(shared));
      // The one that waited got no program, and no token either.
      assert.strictEqual((yield* Ref.get(state)).startCount, 1);
      assert.lengthOf(tokens, 1);

      // Signed in again.
      yield* open(first, shared);
      assert.isTrue(yield* manager.isLive(shared));
      assert.isTrue(yield* works(tokens.at(-1)!));
    }).pipe(
      Effect.ensuring(Deferred.succeed(closing, undefined)),
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 60_000,
          spawnBeforeOpen: true,
          hangFirstSessionScopeClose: true,
          scopeCloseGate: closing,
          beforeOpen: () =>
            Effect.flatMap(Ref.get(state), ({ startCount }) =>
              startCount === 1
                ? Effect.andThen(Deferred.succeed(starting, undefined), Effect.never)
                : Effect.void,
            ),
        }),
      ),
    );
  }).pipe(Effect.scoped),
);

it.effect("ProviderSessionManagerV2 signs out also of what starts while it waits", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const closing = yield* Deferred.make<void>();
    const reached = yield* Deferred.make<void>();
    yield* Effect.gen(function* () {
      const { manager, thread, session, open, token, works } = yield* toolCredentials;
      const [first, second] = [yield* thread("first"), yield* thread("second")];
      yield* open(first, session("first"));
      const signOut = yield* manager
        .closeInstance(modelSelection.instanceId)
        .pipe(Effect.forkScoped({ startImmediately: true }));
      yield* Deferred.await(reached);
      yield* open(second, session("second"));
      const late = yield* token(second);
      assert.isTrue(yield* works(late));
      yield* Deferred.succeed(closing, undefined);
      yield* Fiber.join(signOut);
      assert.isFalse(yield* manager.isLive(session("second")));
      assert.isFalse(yield* works(late));
      assert.strictEqual((yield* Ref.get(state)).closeCount, 2);
    }).pipe(
      Effect.ensuring(Deferred.succeed(closing, undefined)),
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 60_000,
          hangFirstSessionScopeClose: true,
          scopeCloseReached: reached,
          scopeCloseGate: closing,
        }),
      ),
    );
  }).pipe(Effect.scoped),
);

it.effect("ProviderSessionManagerV2 signs out at any step of a start", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    yield* Effect.gen(function* () {
      const { manager, thread, session, open, works } = yield* toolCredentials;
      const tokens = yield* recordTokens;
      const threadId = yield* thread("signed-out");
      // Before that it has not begun, so it counts as one that comes after the sign-out.
      let steps = 5;
      for (let opening = true; opening; steps += 1) {
        const start = yield* open(threadId, session("signed-out")).pipe(
          stepByStep,
          Effect.exit,
          Effect.forkChild({ startImmediately: true }),
        );
        for (let step = 0; step < steps; step += 1) yield* Effect.yieldNow;
        opening = start.pollUnsafe() === undefined;
        yield* manager.closeInstance(modelSelection.instanceId);
        const { startCount, closeCount } = yield* Ref.get(state);
        assert.strictEqual(closeCount, startCount, `after ${steps} steps`);
        for (const issued of tokens) assert.isFalse(yield* works(issued), `after ${steps} steps`);
        yield* Fiber.join(start);
        assert.strictEqual((yield* Ref.get(state)).startCount, startCount, `after ${steps} steps`);
        assert.isFalse(yield* manager.isLive(session("signed-out")), `after ${steps} steps`);
      }
      assert.isAbove(steps, 50);
    }).pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 60_000,
          spawnBeforeOpen: true,
        }),
      ),
    );
  }).pipe(Effect.scoped),
);

it.effect("an ordinary close wins over a start still saving its attachment", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const back = yield* Deferred.make<void>();
    const stalled = yield* Deferred.make<void>();
    const away = yield* Ref.make(false);
    yield* Effect.gen(function* () {
      const { manager, thread, session, open } = yield* toolCredentials;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const id = yield* thread("paused");
      const program = session("paused");
      yield* Ref.set(away, true);
      const starting = yield* open(id, program).pipe(Effect.exit, Effect.forkScoped);
      yield* Deferred.await(stalled);
      yield* manager.close(program);
      assert.strictEqual((yield* Ref.get(state)).closeCount, 1);
      yield* Deferred.succeed(back, undefined);
      const result = yield* Fiber.join(starting);
      const statuses = store
        .getThreadProjection(id)
        .pipe(Effect.map(({ providerSessions }) => providerSessions.map(({ status }) => status)));
      assert.notInclude(yield* statuses, "ready");
      assert.isTrue(Exit.isFailure(result));
      yield* open(id, program);
      assert.deepEqual(yield* statuses, ["ready"]);
    }).pipe(
      Effect.ensuring(Deferred.succeed(back, undefined)),
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 60_000,
          beforeWrite: Effect.flatMap(Ref.getAndSet(away, false), (pause) =>
            pause
              ? Effect.andThen(Deferred.succeed(stalled, undefined), Deferred.await(back))
              : Effect.void,
          ),
        }),
      ),
    );
  }).pipe(Effect.scoped),
);

it.effect.each([
  "nothing else happens",
  "an earlier release is saved",
  "a chat joins the program",
  "a program just started",
] as const)("ProviderSessionManagerV2 signs out though storage is away, while %s", (meanwhile) =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const back = yield* Deferred.make<void>();
    const away = yield* Ref.make(false);
    const stalled = yield* Deferred.make<void>();
    yield* Effect.gen(function* () {
      const { manager, thread, session, open, works } = yield* toolCredentials;
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const tokens = yield* recordTokens;
      const shared = session("shared");
      const [first, second] = [yield* thread("first"), yield* thread("second")];
      if (meanwhile !== "a program just started") yield* open(first, shared);
      yield* Ref.set(away, true);
      const working = yield* (
        meanwhile === "nothing else happens"
          ? Effect.void
          : meanwhile === "an earlier release is saved"
            ? manager.close(shared)
            : open(meanwhile === "a program just started" ? first : second, shared)
      ).pipe(Effect.exit, Effect.forkScoped);
      if (meanwhile !== "nothing else happens") yield* Deferred.await(stalled);
      const signOut = yield* manager
        .closeInstance(modelSelection.instanceId)
        .pipe(Effect.forkScoped({ startImmediately: true }));
      for (let step = 0; step < 2_000 && signOut.pollUnsafe() === undefined; step += 1) {
        yield* Effect.yieldNow;
      }
      assert.isDefined(signOut.pollUnsafe(), "every other account waits as well");
      yield* Fiber.join(signOut);
      assert.isFalse(yield* manager.isLive(shared));
      const { openCount, closeCount } = yield* Ref.get(state);
      assert.deepEqual([openCount, closeCount], [1, 1]);
      assert.lengthOf(tokens, meanwhile === "a chat joins the program" ? 2 : 1);
      for (const issued of tokens) assert.isFalse(yield* works(issued));

      // What waits for storage is still saved.
      yield* Deferred.succeed(back, undefined);
      yield* Fiber.await(working);
      yield* manager.close(shared);
      for (let step = 0; step < 500; step += 1) yield* Effect.yieldNow;
      const { providerSessions } = yield* projectionStore.getThreadProjection(first);
      // One that was not saved as ready yet never is.
      assert.deepEqual(
        providerSessions.map(({ status }) => status),
        meanwhile === "a program just started" ? [] : ["stopped"],
      );
    }).pipe(
      Effect.ensuring(Deferred.succeed(back, undefined)),
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 60_000,
          beforeWrite: Effect.flatMap(Ref.get(away), (stalls) =>
            stalls
              ? Effect.andThen(Deferred.succeed(stalled, undefined), Deferred.await(back))
              : Effect.void,
          ),
        }),
      ),
    );
  }).pipe(Effect.scoped),
);

it.effect("sign-out closes the program even when reading its background tasks stalls", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const reading = yield* Deferred.make<void>();
    const back = yield* Deferred.make<void>();
    const armed = yield* Ref.make(false);
    yield* Effect.gen(function* () {
      const { manager, thread, session, open, works, token } = yield* toolCredentials;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const id = yield* thread("roster");
      const program = session("roster");
      yield* open(id, program);
      const used = yield* token(id);
      yield* Ref.set(armed, true);
      const signOut = yield* manager
        .closeInstance(modelSelection.instanceId)
        .pipe(Effect.uninterruptible, Effect.exit, Effect.forkScoped);
      yield* Deferred.await(reading);
      yield* TestClock.adjust("40 seconds");
      assert.strictEqual((yield* Ref.get(state)).closeCount, 1);
      assert.isFalse(yield* works(used));
      assert.isTrue(Exit.isSuccess(yield* Fiber.join(signOut)));
      yield* Deferred.succeed(back, undefined);
      yield* manager.close(program);
      assert.equal((yield* store.getThreadProjection(id)).providerSessions[0]?.status, "stopped");
    }).pipe(
      Effect.ensuring(Deferred.succeed(back, undefined)),
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 60_000,
          backgroundTasksEndWithProcess: true,
          afterGetThreadRecords: ({ fields }) =>
            Effect.gen(function* () {
              if (fields.includes("providerThreads") && (yield* Ref.getAndSet(armed, false))) {
                yield* Deferred.succeed(reading, undefined);
                yield* Deferred.await(back);
              }
            }),
        }),
      ),
    );
  }).pipe(Effect.scoped),
);

it.effect.each(["is starting and cannot be stopped", "reports while storage is away"] as const)(
  "ProviderSessionManagerV2 says that it could not sign out when a program %s",
  (program) =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const reached = yield* Deferred.make<void>();
      const goOn = yield* Deferred.make<void>();
      const away = yield* Ref.make(false);
      const hold = Deferred.succeed(reached, undefined).pipe(Effect.andThen(Deferred.await(goOn)));
      yield* Effect.gen(function* () {
        const { manager, thread, session, open, providerThread } = yield* toolCredentials;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const threadId = yield* thread("stuck");
        const providerSessionId = session("stuck");
        const opening = yield* open(threadId, providerSessionId).pipe(
          Effect.exit,
          Effect.forkScoped,
        );
        if (program === "reports while storage is away") {
          yield* Fiber.join(opening);
          yield* Ref.set(away, true);
          const native = providerThread(threadId, providerSessionId);
          const { events } = yield* makePendingRuntimeRequestEvents({
            idAllocator,
            threadId,
            providerSessionId,
            providerThread: native,
            now: native.createdAt,
          });
          const request = events.find((event) => event.type === "runtime-request.updated")!;
          yield* Queue.offer((yield* Ref.get(state)).eventQueues.get(String(providerSessionId))!, {
            type: "runtime_request.updated",
            driver: CODEX_DRIVER,
            threadId,
            runtimeRequest: request.payload,
          } as ProviderAdapter.ProviderAdapterV2Event);
        }
        yield* Deferred.await(reached);
        const signOut = yield* manager
          .closeInstance(modelSelection.instanceId)
          // As a sign-out runs it.
          .pipe(Effect.uninterruptible, Effect.exit, Effect.forkScoped({ startImmediately: true }));
        yield* TestClock.adjust("40 seconds");
        assert.isDefined(signOut.pollUnsafe(), "every other account waits as well");
        assert.isTrue(Exit.isFailure(yield* Fiber.join(signOut)));
        yield* Deferred.succeed(goOn, undefined);
        yield* manager.closeInstance(modelSelection.instanceId);
        assert.isFalse(yield* manager.isLive(providerSessionId));
        assert.strictEqual((yield* Ref.get(state)).closeCount, 1);
      }).pipe(
        Effect.ensuring(Deferred.succeed(goOn, undefined)),
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 60_000,
            spawnBeforeOpen: true,
            ...(program === "is starting and cannot be stopped"
              ? { beforeOpen: () => Effect.uninterruptible(hold) }
              : {
                  beforeWrite: Effect.flatMap(Ref.get(away), (stalls) =>
                    stalls ? hold : Effect.void,
                  ),
                }),
          }),
        ),
      );
    }).pipe(Effect.scoped),
);

it.effect.each(["thread.archived", "thread.deleted"] as const)(
  "ProviderSessionManagerV2 closes at once what was starting for a chat that ends (%s)",
  (type) =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const starting = yield* Deferred.make<void>();
      yield* Effect.gen(function* () {
        const { manager, thread, session, open, token, works } = yield* toolCredentials;
        const shared = session("shared");
        const [gone, other] = [yield* thread("gone"), yield* thread("other")];
        const start = yield* open(gone, shared).pipe(Effect.exit, Effect.forkScoped);
        yield* Deferred.await(starting);
        const waiting = yield* open(other, shared).pipe(
          Effect.forkScoped({ startImmediately: true }),
        );
        yield* saveChatAs(gone, type);
        yield* manager.detach({
          providerSessionId: shared,
          threadId: gone,
          revokeMcpCredential: true,
        });
        assert.strictEqual((yield* Ref.get(state)).closeCount, 1, "its program goes on");
        assert.isTrue(Exit.isFailure(yield* Fiber.join(start)));
        // A chat that waited for the same program gets one of its own.
        yield* Fiber.join(waiting);
        assert.strictEqual((yield* Ref.get(state)).startCount, 2);
        assert.isTrue(yield* manager.isLive(shared));
        assert.isTrue(yield* works(yield* token(other)));
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 60_000,
            spawnBeforeOpen: true,
            beforeOpen: () =>
              Effect.flatMap(Ref.get(state), ({ startCount }) =>
                startCount === 1
                  ? Effect.andThen(Deferred.succeed(starting, undefined), Effect.never)
                  : Effect.void,
              ),
          }),
        ),
      );
    }).pipe(Effect.scoped),
);

/** Another native thread of the same chat. */
const anotherThread = (providerThread: OrchestrationV2ProviderThread, nativeThreadId: string) =>
  Effect.map(IdAllocator.IdAllocatorV2, (idAllocator) =>
    makeProviderThread({
      idAllocator,
      threadId: providerThread.appThreadId!,
      providerSessionId: providerThread.providerSessionId!,
      now: providerThread.createdAt,
      nativeThreadId,
    }),
  );

/** Stops `effect` after that many of its steps. False when it was through before. */
const cutAfter = <A, E, R>(effect: Effect.Effect<A, E, R>, steps: number) =>
  Effect.gen(function* () {
    const fiber = yield* effect.pipe(stepByStep, Effect.forkChild({ startImmediately: true }));
    for (let step = 0; step < steps; step += 1) yield* Effect.yieldNow;
    const cut = fiber.pollUnsafe() === undefined;
    yield* Fiber.interrupt(fiber);
    return cut;
  });

it.effect("ProviderSessionManagerV2 leaves no session behind when its start is cut anywhere", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    yield* Effect.gen(function* () {
      const { manager, thread, session, open, token, works } = yield* toolCredentials;
      const registry = yield* McpSessionRegistry.McpSessionRegistry;
      const { issue } = registry;
      let issued = "";
      Object.assign(registry, {
        issue: (request: McpSessionRegistry.McpCredentialRequest) =>
          issue(request).pipe(
            Effect.tap(({ config }) =>
              Effect.sync(() => {
                issued = config.authorizationHeader.replace(/^Bearer /, "");
              }),
            ),
          ),
      });
      let steps = 0;
      for (let cut = true; cut; steps += 1) {
        const threadId = yield* thread(`cut-${steps}`);
        const providerSessionId = session(`cut-${steps}`);
        issued = "";
        const before = yield* Ref.get(state);
        cut = yield* cutAfter(open(threadId, providerSessionId), steps);
        if (yield* manager.isLive(providerSessionId)) {
          // Only a start that was through, whose session then ends by itself when idle.
          yield* TestClock.adjust("2 minutes");
          for (let wait = 0; wait < 5_000 && (yield* token(threadId)) !== ""; wait += 1) {
            yield* Effect.yieldNow;
          }
        }
        assert.isFalse(yield* manager.isLive(providerSessionId), `after ${steps} steps`);
        assert.isFalse(yield* works(issued), `after ${steps} steps`);
        assert.strictEqual(yield* token(threadId), "");
        const after = yield* Ref.get(state);
        assert.isAtLeast(
          after.closeCount - before.closeCount,
          after.openCount - before.openCount,
          `after ${steps} steps`,
        );
      }
      assert.isAbove(steps, 100);
    }).pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 60_000, spawnBeforeOpen: true })));
  }),
);

it.effect("ProviderSessionManagerV2 ends a chat's tools wherever its detach is cut", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    yield* Effect.gen(function* () {
      const { manager, thread, session, open, token, works, providerThread, workingThread } =
        yield* toolCredentials;
      const shared = session("shared");
      const other = yield* workingThread(shared);
      const detached: Array<string> = [];
      for (const revokeMcpCredential of [false, true]) {
        let steps = 0;
        for (let cut = true; cut; steps += 1) {
          const threadId = yield* thread(`detach-cut-${revokeMcpCredential}-${steps}`);
          const runtime = yield* open(threadId, shared);
          yield* runtime.resumeThread({
            threadId,
            providerThread: providerThread(threadId, shared),
          });
          detached.push(yield* token(threadId));
          cut = yield* cutAfter(
            manager.detach({ providerSessionId: shared, threadId, revokeMcpCredential }),
            steps,
          );
          // The process goes on, so nothing but the thread's own unload ends them.
          yield* TestClock.adjust("61 seconds");
          for (let wait = 0; wait < 5_000 && (yield* token(threadId)) !== ""; wait += 1) {
            yield* Effect.yieldNow;
          }
          assert.strictEqual(yield* token(threadId), "", `after ${steps} steps`);
        }
        assert.isAbove(steps, 20);
      }
      for (const old of detached) assert.isFalse(yield* works(old));
      assert.isTrue(yield* works(yield* token(other)));
    }).pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 60_000 })));
  }).pipe(Effect.scoped),
);

it.effect.each(["idle", "running"])(
  "ProviderSessionManagerV2 ends the process of a chat (%s) that leaves it, wherever that is cut",
  (doing) =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      yield* Effect.gen(function* () {
        const { manager, thread, session, open, token, works, providerThread } =
          yield* toolCredentials;
        let steps = 0;
        // Some more once it has left, for what comes after.
        for (let after = 0; after < 30; steps += 1) {
          const threadId = yield* thread(`exclusive-cut-${steps}`);
          const own = session(`exclusive-cut-${steps}`);
          const runtime = yield* open(threadId, own);
          const old = yield* token(threadId);
          if (doing === "running") {
            yield* startToolTurn(runtime, threadId, providerThread(threadId, own));
          }
          const { closeCount } = yield* Ref.get(state);
          yield* cutAfter(manager.detach({ providerSessionId: own, threadId }), steps);
          for (let wait = 0; wait < 1_000 && (yield* works(old)); wait += 1) {
            yield* Effect.yieldNow;
          }
          // Cut before it left, the chat still has the process. Either way its next message works.
          const left = !(yield* manager.isLive(own));
          if (left) after += 1;
          assert.strictEqual((yield* Ref.get(state)).closeCount, closeCount + (left ? 1 : 0));
          assert.strictEqual(yield* works(old), !left, `after ${steps} steps`);
          yield* open(threadId, own);
          yield* manager.close(own);
        }
        assert.isAbove(steps, 20);
      }).pipe(
        Effect.provide(
          layerTest({ state, idleTimeoutMs: 60_000, capabilities: ExclusiveCapabilities }),
        ),
      );
    }),
);

/** Records a task the lead gave the second thread, which is done. */
const writeTask = Effect.fnUntraced(function* (input: {
  readonly lead: ThreadId;
  readonly origin: "app_owned" | "provider_native";
  readonly providerThreads: readonly [OrchestrationV2ProviderThread, OrchestrationV2ProviderThread];
}) {
  const eventSink = yield* EventSink.EventSinkV2;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const now = yield* DateTime.now;
  const { lead, origin, providerThreads } = input;
  const taskId = NodeId.make("node:tool-credential-task");
  const provider = {
    driver: CODEX_DRIVER,
    providerInstanceId: modelSelection.instanceId,
    occurredAt: now,
  };
  yield* eventSink.write({
    events: [
      ...(yield* Effect.forEach(providerThreads, (payload) =>
        Effect.map(idAllocator.allocate.event({ threadId: lead }), (id) => ({
          ...provider,
          id,
          type: "provider-thread.updated" as const,
          threadId: lead,
          payload,
        })),
      )),
      {
        ...provider,
        id: yield* idAllocator.allocate.event({ threadId: lead }),
        type: "subagent.updated",
        threadId: lead,
        payload: {
          id: taskId,
          threadId: lead,
          runId: null,
          parentNodeId: taskId,
          origin,
          createdBy: "agent",
          driver: CODEX_DRIVER,
          providerInstanceId: modelSelection.instanceId,
          providerThreadId: providerThreads[1].id,
          childThreadId: providerThreads[1].appThreadId,
          nativeTaskRef: null,
          prompt: "Look at it",
          title: null,
          model: null,
          status: "completed",
          result: "Looked at it",
          startedAt: now,
          completedAt: now,
          updatedAt: now,
        },
      },
    ],
  });
});

it.effect.each([
  // They leave with it.
  ["settled", "ends", "subagents its process still has", "provider_native"],
  ["idle", "keeps", "subagents its process still has", "provider_native"],
  // A chat of its own, with tools of its own.
  ["settled", "ends", "chat it gave a task to in the same process", "app_owned"],
  ["idle", "ends", "chat it gave a task to in the same process", "app_owned"],
] as const)(
  "ProviderSessionManagerV2 with a %s chat %s its tools despite the %s",
  ([left, outcome, , origin]) =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const loadedSubagents = yield* Ref.make<ReadonlyArray<OrchestrationV2ProviderThread>>([]);
      yield* Effect.gen(function* () {
        const { manager, thread, session, open, token, works, providerThread, workingThread } =
          yield* toolCredentials;
        const shared = session("shared");
        yield* workingThread(shared);
        const lead = yield* thread("lead");
        const runtime = yield* open(lead, shared);
        const native = providerThread(lead, shared);
        const resume = runtime.resumeThread({ threadId: lead, providerThread: native });
        yield* resume;
        const subagent = providerThread(ThreadId.make("thread-tool-credential-subagent"), shared);
        yield* writeTask({ lead, origin, providerThreads: [native, subagent] });
        if (origin === "provider_native") yield* Ref.set(loadedSubagents, [subagent]);
        const leadToken = yield* token(lead);
        if (left === "idle") yield* TestClock.adjust("61 seconds");
        else yield* manager.detach({ providerSessionId: shared, threadId: lead });
        assert.include((yield* Ref.get(state)).unloadedNativeThreadIds, `native-${lead}`);
        const kept = outcome === "keeps";
        assert.strictEqual(yield* works(leadToken), kept);
        yield* resume;
        assert.strictEqual((yield* token(lead)) === leadToken, kept);
        // Archived, the chat and its subagents have none.
        yield* manager.detach({
          providerSessionId: shared,
          threadId: lead,
          revokeMcpCredential: true,
        });
        assert.isFalse(yield* works(leadToken));
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 60_000,
            runtime: { loadedSubagents: () => Ref.get(loadedSubagents) },
          }),
        ),
      );
    }).pipe(Effect.scoped),
);

it.effect("ProviderSessionManagerV2 ends an idle chat's tools once its subagents are gone", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const loadedSubagents = yield* Ref.make<ReadonlyArray<OrchestrationV2ProviderThread>>([]);
    yield* Effect.gen(function* () {
      const { thread, session, open, token, works, providerThread, workingThread } =
        yield* toolCredentials;
      const shared = session("shared");
      yield* workingThread(shared);
      const lead = yield* thread("lead");
      const runtime = yield* open(lead, shared);
      const native = providerThread(lead, shared);
      yield* runtime.resumeThread({ threadId: lead, providerThread: native });
      const subagent = providerThread(ThreadId.make("thread-tool-credential-subagent"), shared);
      yield* writeTask({ lead, origin: "provider_native", providerThreads: [native, subagent] });
      yield* Ref.set(loadedSubagents, [subagent]);
      const leadToken = yield* token(lead);
      yield* TestClock.adjust("119 seconds");
      assert.deepEqual((yield* Ref.get(state)).unloadedNativeThreadIds, [`native-${lead}`]);
      assert.isTrue(yield* works(leadToken));
      yield* Ref.set(loadedSubagents, []);
      yield* TestClock.adjust("2 seconds");
      assert.isFalse(yield* works(leadToken));

      // Back later, it has nothing of them there, whatever its records say.
      yield* runtime.resumeThread({ threadId: lead, providerThread: native });
      const back = yield* token(lead);
      assert.isTrue(yield* works(back));
      yield* TestClock.adjust("61 seconds");
      assert.isFalse(yield* works(back));
    }).pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 60_000,
          runtime: { loadedSubagents: () => Ref.get(loadedSubagents) },
        }),
      ),
    );
  }).pipe(Effect.scoped),
);

it.effect(
  "ProviderSessionManagerV2 keeps a settled chat's tools for a subagent whose own chat goes on",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const loadedSubagents = yield* Ref.make<ReadonlyArray<OrchestrationV2ProviderThread>>([]);
      yield* Effect.gen(function* () {
        const { manager, thread, session, open, token, works, providerThread, workingThread } =
          yield* toolCredentials;
        const shared = session("shared");
        yield* workingThread(shared);
        const [lead, opened] = [yield* thread("lead"), yield* thread("subagent")];
        const runtime = yield* open(lead, shared);
        const native = providerThread(lead, shared);
        yield* runtime.resumeThread({ threadId: lead, providerThread: native });
        const subagent = providerThread(opened, shared);
        yield* writeTask({ lead, origin: "provider_native", providerThreads: [native, subagent] });
        yield* Ref.set(loadedSubagents, [subagent]);
        // Codex goes on with the lead's tools when the user writes to the subagent.
        yield* open(opened, shared);
        yield* runtime.resumeThread({ threadId: opened, providerThread: subagent });
        const leadToken = yield* token(lead);
        yield* manager.detach({ providerSessionId: shared, threadId: lead });
        assert.deepEqual((yield* Ref.get(state)).unloadedNativeThreadIds, [`native-${lead}`]);
        assert.isTrue(yield* works(leadToken));

        yield* TestClock.adjust("61 seconds");
        assert.include((yield* Ref.get(state)).unloadedNativeThreadIds, `native-${opened}`);
        yield* Ref.set(loadedSubagents, []);
        yield* TestClock.adjust("61 seconds");
        assert.isFalse(yield* works(leadToken));
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 60_000,
            runtime: { loadedSubagents: () => Ref.get(loadedSubagents) },
          }),
        ),
      );
    }).pipe(Effect.scoped),
);

it.effect.each(["back without a turn", "on another thread", "not let go of"] as const)(
  "ProviderSessionManagerV2 ends a chat's tools whatever it had loaded before (%s)",
  (kind) =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const unload = yield* Ref.make<Effect.Effect<void>>(Effect.void);
      yield* Effect.gen(function* () {
        const { manager, thread, session, open, token, works, providerThread, workingThread } =
          yield* toolCredentials;
        const shared = session("shared");
        yield* workingThread(shared);
        const threadId = yield* thread("again");
        const first = providerThread(threadId, shared);
        const second = yield* anotherThread(first, "second");
        yield* writeTask({ lead: threadId, origin: "app_owned", providerThreads: [first, second] });
        const runtime = yield* open(threadId, shared);
        const use = (native: OrchestrationV2ProviderThread) =>
          runtime.resumeThread({ threadId, providerThread: native });
        const ends = Effect.gen(function* () {
          const current = yield* token(threadId);
          assert.isTrue(yield* works(current));
          yield* TestClock.adjust("61 seconds");
          assert.isFalse(yield* works(current));
        });
        yield* use(first);
        const firstToken = yield* token(threadId);
        if (kind === "not let go of") {
          // The process keeps it for now, and the chat goes on with another one, as after an undo.
          yield* Ref.set(unload, Effect.die("not unloaded"));
          yield* manager.detach({ providerSessionId: shared, threadId });
          yield* use(second);
          assert.strictEqual(yield* token(threadId), firstToken);
          yield* Ref.set(unload, Effect.void);
        } else {
          yield* TestClock.adjust("61 seconds");
          assert.isFalse(yield* works(firstToken));
          if (kind === "on another thread") yield* use(second);
          else yield* open(threadId, shared);
        }
        yield* ends;
        assert.deepEqual(
          (yield* Ref.get(state)).unloadedNativeThreadIds,
          kind === "back without a turn"
            ? [`native-${threadId}`]
            : [`native-${threadId}`, "second"],
        );
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 60_000,
            beforeUnload: Effect.flatten(Ref.get(unload)),
          }),
        ),
      );
    }).pipe(Effect.scoped),
);

it.effect.each(["ensureThread", "forkThread", "rollbackThread"] as const)(
  "ProviderSessionManagerV2 unloads what %s loaded for a chat when no turn follows",
  (load) =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const made = yield* Ref.make<Effect.Effect<OrchestrationV2ProviderThread>>(Effect.never);
      yield* Effect.gen(function* () {
        const { manager, thread, session, open, token, works, providerThread, workingThread } =
          yield* toolCredentials;
        const shared = session("shared");
        yield* workingThread(shared);
        const threadId = yield* thread("stopped");
        const before = providerThread(threadId, shared);
        const after = yield* anotherThread(before, "after");
        yield* Ref.set(made, Effect.succeed(after));
        const runtime = yield* open(threadId, shared);
        const chat = { threadId, modelSelection, runtimePolicy };
        const run: Effect.Effect<unknown, ProviderAdapter.ProviderAdapterV2Error> =
          load === "ensureThread"
            ? runtime.ensureThread({ ...chat, providerSessionId: shared, title: "Stopped" })
            : load === "forkThread"
              ? runtime.forkThread({
                  ...chat,
                  sourceProviderThread: before,
                  sourceProviderTurns: [],
                  targetThreadId: threadId,
                })
              : runtime.rollbackThread({
                  ...chat,
                  providerThread: before,
                  target: {
                    type: "thread_start",
                    checkpointId: CheckpointId.make("checkpoint:tool-credential"),
                    appRunOrdinal: 0,
                  },
                  providerThreadTurns: [],
                });
        yield* TestClock.adjust("50 seconds");
        yield* run;
        const current = yield* token(threadId);
        yield* TestClock.adjust("59 seconds");
        assert.isTrue(yield* works(current));
        assert.deepEqual((yield* Ref.get(state)).unloadedNativeThreadIds, []);
        yield* TestClock.adjust("2 seconds");
        assert.include((yield* Ref.get(state)).unloadedNativeThreadIds, "after");
        assert.isFalse(yield* works(current));
        assert.isTrue(yield* manager.isLive(shared));

        // Stopped while the program still loads it, the chat's tools end too.
        yield* Ref.set(made, Effect.never);
        const loading = yield* run.pipe(Effect.forkChild({ startImmediately: true }));
        for (let step = 0; step < 100; step += 1) yield* Effect.yieldNow;
        const next = yield* token(threadId);
        assert.isTrue(yield* works(next));
        yield* TestClock.adjust("50 seconds");
        assert.isTrue(yield* works(next));
        yield* Fiber.interrupt(loading);
        yield* TestClock.adjust("61 seconds");
        assert.isFalse(yield* works(next));
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 60_000,
            runtime: {
              ensureThread: () => Effect.flatten(Ref.get(made)),
              forkThread: () => Effect.flatten(Ref.get(made)),
              rollbackThread: () =>
                Effect.flatten(Ref.get(made)).pipe(
                  Effect.map((providerThread) => ({
                    providerThread,
                    messages: [],
                    runtimeRequests: [],
                  })),
                ),
            },
          }),
        ),
      );
    }).pipe(Effect.scoped),
);

it.effect("ProviderSessionManagerV2 asks again for a thread its program did not let go of", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const unload = yield* Ref.make<Effect.Effect<void>>(Effect.die("not unloaded"));
    yield* Effect.gen(function* () {
      const { manager, thread, session, open, token, works, providerThread, workingThread } =
        yield* toolCredentials;
      const shared = session("shared");
      yield* workingThread(shared);
      const threadId = yield* thread("recorded");
      yield* open(threadId, shared);
      // Only the chat's records name these.
      const first = providerThread(threadId, shared);
      const providerThreads = [first, yield* anotherThread(first, "second")] as const;
      yield* writeTask({ lead: threadId, origin: "app_owned", providerThreads });
      const left = yield* token(threadId);
      yield* manager.detach({ providerSessionId: shared, threadId });
      assert.isTrue(yield* works(left));
      yield* TestClock.adjust("61 seconds");
      assert.isTrue(yield* works(left));
      yield* Ref.set(unload, Effect.void);
      yield* TestClock.adjust("61 seconds");
      const { unloadedNativeThreadIds } = yield* Ref.get(state);
      assert.sameMembers([...unloadedNativeThreadIds], [`native-${threadId}`, "second"]);
      assert.isFalse(yield* works(left));
    }).pipe(
      Effect.provide(
        layerTest({ state, idleTimeoutMs: 60_000, beforeUnload: Effect.flatten(Ref.get(unload)) }),
      ),
    );
  }).pipe(Effect.scoped),
);

/** The clock, and how many sleeps are going on. */
const countSleeps = Effect.gen(function* () {
  const clock = yield* Clock.Clock;
  let waiting = 0;
  const counting = Object.assign(Object.create(clock) as Clock.Clock, {
    sleep: (duration: Duration.Duration) =>
      Effect.acquireUseRelease(
        Effect.sync(() => (waiting += 1)),
        () => clock.sleep(duration),
        () => Effect.sync(() => (waiting -= 1)),
      ),
  });
  return { clock: counting, waiting: () => waiting };
});

it.effect("ProviderSessionManagerV2 waits once for a chat however often it comes and goes", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const { clock, waiting } = yield* countSleeps;
    yield* Effect.gen(function* () {
      const { manager, thread, session, open, providerThread, workingThread } =
        yield* toolCredentials;
      const shared = session("shared");
      yield* workingThread(shared);
      const threadId = yield* thread("restless");
      const comeAndGo = Effect.gen(function* () {
        const runtime = yield* open(threadId, shared);
        yield* runtime.resumeThread({ threadId, providerThread: providerThread(threadId, shared) });
        yield* manager.detach({ providerSessionId: shared, threadId });
        yield* open(threadId, shared);
        yield* manager.detach({ providerSessionId: shared, threadId });
      });
      yield* comeAndGo;
      const before = waiting();
      yield* Effect.repeat(comeAndGo, { times: 20 });
      assert.strictEqual(waiting(), before);
    }).pipe(
      Effect.provide(layerTest({ state, idleTimeoutMs: 60_000 })),
      Effect.provideService(Clock.Clock, clock),
    );
  }).pipe(Effect.scoped),
);

it.effect("ProviderSessionManagerV2 waits for no chat of a shared program that ended", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const { clock, waiting } = yield* countSleeps;
    yield* Effect.gen(function* () {
      const { manager, thread, session, open, providerThread } = yield* toolCredentials;
      const openAndClose = Effect.fnUntraced(function* (chats: number) {
        const shared = session(`shared-by-${chats}`);
        for (let index = 0; index < chats; index += 1) {
          const threadId = yield* thread(`idle-${chats}-${index}`);
          const native = providerThread(threadId, shared);
          const runtime = yield* open(threadId, shared);
          yield* runtime.resumeThread({ threadId, providerThread: native });
          // Half of them left already.
          if (index % 2 === 1) yield* manager.detach({ providerSessionId: shared, threadId });
        }
        const most = waiting();
        yield* manager.close(shared);
        return most;
      });
      yield* openAndClose(2);
      const before = waiting();
      assert.isAbove(yield* openAndClose(10), before + 4);
      assert.strictEqual(waiting(), before);
    }).pipe(
      Effect.provide(layerTest({ state, idleTimeoutMs: 60_000 })),
      Effect.provideService(Clock.Clock, clock),
    );
  }),
);

it.effect.each([
  ["in a program others use", "stays loaded"],
  ["alone in its program", "stays loaded"],
  ["idle for long already", "gets its tools back"],
  ["on another network", "keeps its tools"],
  ["settled", "keeps its tools"],
] as const)(
  "ProviderSessionManagerV2 with a side chat open, a chat that is %s %s until it closes",
  ([kind]) =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const address = yield* Ref.make("10.0.1.2");
      // The chat's command servers, which the side chat starts with the same addresses.
      let relayCloses = 0;
      yield* Effect.gen(function* () {
        const { manager, thread, session, open, token, works, providerThread, workingThread } =
          yield* toolCredentials;
        const shared = session("shared");
        if (kind !== "alone in its program") yield* workingThread(shared);
        const threadId = yield* thread("main");
        const runtime = yield* open(threadId, shared);
        yield* runtime.resumeThread({ threadId, providerThread: providerThread(threadId, shared) });
        const windows = Effect.forEach(
          [1, 2, 3, 4],
          () => TestClock.adjust("61 seconds").pipe(Effect.andThen(Effect.yieldNow)),
          { discard: true },
        );
        if (kind === "idle for long already") {
          yield* windows;
          assert.strictEqual(yield* token(threadId), "");
        } else {
          yield* TestClock.adjust("50 seconds");
        }
        const unloaded = Ref.get(state).pipe(
          Effect.map((current) => current.unloadedNativeThreadIds.length),
        );
        const before = yield* unloaded;
        const sideChat = yield* Scope.make();
        yield* manager.holdThread!({ threadId, providerSessionId: shared }).pipe(
          Scope.provide(sideChat),
        );
        const used = yield* token(threadId);
        relayCloses = 0;
        if (kind === "on another network") {
          yield* Ref.set(address, "10.0.7.7");
          yield* open(threadId, shared);
        }
        if (kind === "settled") yield* manager.detach({ providerSessionId: shared, threadId });
        const gone = kind === "on another network" || kind === "settled";
        yield* windows;
        assert.isTrue(yield* works(used));
        assert.strictEqual(yield* unloaded, before + (gone ? 1 : 0));
        assert.strictEqual(relayCloses, 0);

        yield* Scope.close(sideChat, Exit.void);
        yield* windows;
        assert.isFalse(yield* works(used));
        assert.isAbove(relayCloses, 0);
        assert.strictEqual(yield* manager.isLive(shared), kind !== "alone in its program");
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 60_000,
            releaseOnNetworkChange: Effect.succeed(true),
          }).pipe(
            Layer.provide(
              Layer.mock(CommandRelay.CommandRelay)({
                relay: (current) => Effect.succeed(current),
                close: () => Effect.sync(() => void (relayCloses += 1)),
              }),
            ),
          ),
        ),
        Effect.provideService(HostProcess.InternetAddress, Ref.get(address)),
        Effect.provideService(HostProcess.NetworkInterfaces, () => ({})),
      );
    }).pipe(Effect.scoped),
);

it.effect.each(["it was idle for long", "memory is short"] as const)(
  "ProviderSessionManagerV2 keeps a program that a side chat takes just before it ends, as %s",
  (why) =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const asked = yield* Deferred.make<void>();
      const answer = yield* Deferred.make<void>();
      const ask = Deferred.succeed(asked, undefined).pipe(
        Effect.andThen(Deferred.await(answer)),
        Effect.as(false),
      );
      const pressed = why === "memory is short";
      yield* Effect.gen(function* () {
        const { manager, session, open, token, works } = yield* toolCredentials;
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const now = yield* DateTime.now;
        const [lead, threadId] = [ThreadId.make("thread-held-lead"), ThreadId.make("thread-held")];
        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({ idAllocator, threadId: lead, now }),
            yield* makeThreadCreatedEvent({
              idAllocator,
              threadId,
              now,
              creationSource: "server",
              lineage: {
                parentThreadId: lead,
                relationshipToParent: "subagent",
                rootThreadId: lead,
              },
            }),
          ],
        });
        const own = session("own");
        yield* open(threadId, own);
        const used = yield* token(threadId);
        yield* TestClock.adjust(pressed ? "10 minutes" : "30 minutes").pipe(Effect.forkScoped);
        yield* Deferred.await(asked);
        const sideChat = yield* Scope.make();
        yield* manager.holdThread!({ threadId, providerSessionId: own }).pipe(
          Scope.provide(sideChat),
        );
        yield* Deferred.succeed(answer, undefined);
        for (let window = 0; window < 3; window += 1) {
          yield* TestClock.adjust("31 minutes");
          assert.isTrue(yield* manager.isLive(own));
          assert.isTrue(yield* works(used));
        }
        yield* Scope.close(sideChat, Exit.void);
        for (let window = 0; window < 3; window += 1) yield* TestClock.adjust("31 minutes");
        assert.isFalse(yield* manager.isLive(own));
        assert.isFalse(yield* works(used));
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            ...(pressed
              ? {
                  capabilities: ExclusiveCapabilities,
                  readMemoryPressure: Effect.succeed({ reason: "almost none left" }),
                  hasExtraLiveProcesses: () => Effect.succeed(false),
                }
              : {}),
            hasPendingBackgroundWork: ask,
          }),
        ),
      );
    }).pipe(Effect.scoped),
);

it.effect("ProviderSessionManagerV2 archives a chat with a side chat open without its tools", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    yield* Effect.gen(function* () {
      const { manager, thread, session, open, token, works, workingThread } =
        yield* toolCredentials;
      const shared = session("shared");
      yield* workingThread(shared);
      const threadId = yield* thread("main");
      yield* open(threadId, shared);
      yield* manager.holdThread!({ threadId, providerSessionId: shared });
      const used = yield* token(threadId);
      yield* manager.detach({ providerSessionId: shared, threadId, revokeMcpCredential: true });
      assert.isFalse(yield* works(used));
      // A chat that is not there gets none for a side chat.
      yield* manager.holdThread!({ threadId, providerSessionId: shared });
      assert.strictEqual(yield* token(threadId), "");
    }).pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 60_000 })));
  }).pipe(Effect.scoped),
);

it.effect("ProviderSessionManagerV2 keeps a chat whose start takes longer than the idle time", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const loaded = yield* Deferred.make<void>();
    yield* Effect.gen(function* () {
      const { thread, session, open, token, works, providerThread, workingThread } =
        yield* toolCredentials;
      const shared = session("shared");
      const threadId = yield* thread("slow");
      const runtime = yield* open(threadId, shared);
      const start = yield* runtime
        .rollbackThread({
          modelSelection,
          runtimePolicy,
          providerThread: providerThread(threadId, shared),
          target: {
            type: "thread_start",
            checkpointId: CheckpointId.make("checkpoint:tool-credential"),
            appRunOrdinal: 0,
          },
          providerThreadTurns: [],
        })
        .pipe(Effect.forkScoped({ startImmediately: true }));
      yield* workingThread(shared);
      const own = yield* token(threadId);
      // A computer that slept meanwhile, for example.
      for (let window = 0; window < 3; window += 1) yield* TestClock.adjust("61 seconds");
      assert.deepEqual((yield* Ref.get(state)).unloadedNativeThreadIds, []);
      assert.isTrue(yield* works(own));
      yield* Deferred.succeed(loaded, undefined);
      yield* Fiber.join(start);
      yield* TestClock.adjust("59 seconds");
      assert.isTrue(yield* works(own));
      yield* TestClock.adjust("2 seconds");
      assert.isFalse(yield* works(own));
    }).pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 60_000,
          runtime: {
            rollbackThread: ({ providerThread }) =>
              Deferred.await(loaded).pipe(
                Effect.as({ providerThread, messages: [], runtimeRequests: [] }),
              ),
          },
        }),
      ),
    );
  }).pipe(Effect.scoped),
);

it.effect(
  "ProviderSessionManagerV2 ends a chat's tools wherever its unload for a new network is cut",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const address = yield* Ref.make("10.0.1.2");
      yield* Effect.gen(function* () {
        const { thread, session, open, token, works, providerThread, workingThread } =
          yield* toolCredentials;
        const shared = session("shared");
        yield* workingThread(shared);
        let steps = 0;
        for (let cut = true; cut; steps += 1) {
          const threadId = yield* thread(`moved-${steps}`);
          const native = providerThread(threadId, shared);
          const runtime = yield* open(threadId, shared);
          yield* runtime.resumeThread({ threadId, providerThread: native });
          const left = yield* token(threadId);
          yield* Ref.set(address, `10.0.${steps % 200}.7`);
          cut = yield* cutAfter(open(threadId, shared), steps);
          const last = yield* token(threadId);
          for (let window = 0; window < 3; window += 1) yield* TestClock.adjust("61 seconds");
          assert.isFalse(yield* works(left), `after ${steps} steps`);
          assert.isFalse(yield* works(last), `after ${steps} steps`);
          assert.include(
            (yield* Ref.get(state)).unloadedNativeThreadIds,
            native.nativeThreadRef!.nativeId,
            `after ${steps} steps`,
          );
        }
        assert.isAbove(steps, 20);
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 60_000,
            releaseOnNetworkChange: Effect.succeed(true),
            runtime: { loadedSubagents: () => Effect.succeed([]) },
          }),
        ),
        Effect.provideService(HostProcess.InternetAddress, Ref.get(address)),
        Effect.provideService(HostProcess.NetworkInterfaces, () => ({})),
      );
    }).pipe(Effect.scoped),
);

// Codex ends the command a minute after the unload, as the end of a program of its own would.
it.effect(
  "ProviderSessionManagerV2 unloads a settled chat at once, with what it left running",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const running = yield* Ref.make(true);
      yield* Effect.gen(function* () {
        const { manager, thread, session, open, token, works, providerThread, workingThread } =
          yield* toolCredentials;
        const shared = session("shared");
        yield* workingThread(shared);
        const threadId = yield* thread("settled");
        const runtime = yield* open(threadId, shared);
        yield* runtime.resumeThread({ threadId, providerThread: providerThread(threadId, shared) });
        const left = yield* token(threadId);
        yield* manager.detach({ providerSessionId: shared, threadId });
        assert.deepEqual((yield* Ref.get(state)).unloadedNativeThreadIds, [`native-${threadId}`]);
        assert.isTrue(yield* works(left));
        yield* Ref.set(running, false);
        yield* TestClock.adjust("61 seconds");
        assert.isFalse(yield* works(left));
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 60_000,
            hasPendingBackgroundWorkForThread: Ref.get(running),
          }),
        ),
      );
    }).pipe(Effect.scoped),
);

it.effect("ProviderSessionManagerV2 unloads what an archived chat left working behind", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const unload = yield* Ref.make<Effect.Effect<void>>(Effect.die("not unloaded"));
    yield* Effect.gen(function* () {
      const { manager, thread, session, open, token, works, providerThread, workingThread } =
        yield* toolCredentials;
      const shared = session("shared");
      yield* workingThread(shared);
      const threadId = yield* thread("archived");
      const runtime = yield* open(threadId, shared);
      yield* runtime.resumeThread({ threadId, providerThread: providerThread(threadId, shared) });
      const left = yield* token(threadId);
      yield* manager.detach({ providerSessionId: shared, threadId });
      assert.isTrue(yield* works(left));
      yield* Ref.set(unload, Effect.void);
      yield* manager.detach({ providerSessionId: shared, threadId, revokeMcpCredential: true });
      assert.isFalse(yield* works(left));
      assert.deepEqual((yield* Ref.get(state)).unloadedNativeThreadIds, [`native-${threadId}`]);
    }).pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 60_000,
          hasPendingBackgroundWorkForThread: Effect.succeed(true),
          beforeUnload: Effect.flatten(Ref.get(unload)),
        }),
      ),
    );
  }).pipe(Effect.scoped),
);

it.effect(
  "ProviderSessionManagerV2 leaves a chat loaded when the one that gave it a task leaves",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const working = yield* Ref.make(false);
      yield* Effect.gen(function* () {
        const { manager, thread, session, open, token, works, providerThread, workingThread } =
          yield* toolCredentials;
        const shared = session("shared");
        yield* workingThread(shared);
        const [lead, task] = [yield* thread("lead"), yield* thread("task")];
        const native = providerThread(task, shared);
        for (const threadId of [lead, task]) {
          const runtime = yield* open(threadId, shared);
          yield* runtime.resumeThread({
            threadId,
            providerThread: providerThread(threadId, shared),
          });
        }
        yield* writeTask({
          lead,
          origin: "app_owned",
          providerThreads: [providerThread(lead, shared), native],
        });
        const [leadToken, taskToken] = [yield* token(lead), yield* token(task)];
        // The lead's own command runs on, so its process is looked at again later.
        yield* Ref.set(working, true);
        yield* manager.detach({ providerSessionId: shared, threadId: lead });
        yield* TestClock.adjust("50 seconds");
        yield* (yield* open(task, shared)).resumeThread({ threadId: task, providerThread: native });
        yield* Ref.set(working, false);
        yield* TestClock.adjust("11 seconds");
        assert.isFalse(yield* works(leadToken));
        assert.isTrue(yield* works(taskToken));
        assert.notInclude((yield* Ref.get(state)).unloadedNativeThreadIds, `native-${task}`);
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 60_000,
            hasPendingBackgroundWorkForThread: Ref.get(working),
          }),
        ),
      );
    }).pipe(Effect.scoped),
);

it.effect("ProviderSessionManagerV2 ends an idle chat's tools when its process unloads it", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const unload = yield* Ref.make<Effect.Effect<void>>(Effect.void);
    yield* Effect.gen(function* () {
      const { manager, thread, session, open, token, works, providerThread, workingThread } =
        yield* toolCredentials;
      const shared = session("shared");
      const working = yield* workingThread(shared);
      const idle = yield* thread("idle");
      const runtime = yield* open(idle, shared);
      const resume = runtime.resumeThread({
        threadId: idle,
        providerThread: providerThread(idle, shared),
      });
      yield* resume;
      const [workingToken, first] = [yield* token(working), yield* token(idle)];
      yield* TestClock.adjust("59 seconds");
      assert.isTrue(yield* works(first));
      yield* TestClock.adjust("2 seconds");
      assert.lengthOf((yield* Ref.get(state)).unloadedNativeThreadIds, 1);
      assert.isFalse(yield* works(first));
      assert.strictEqual(yield* token(idle), "");
      assert.isTrue(yield* works(workingToken));

      // Its next turn, on the same process, has working tools before the thread is loaded again.
      yield* open(idle, shared);
      const second = yield* token(idle);
      assert.isTrue(yield* works(second));
      yield* resume;
      assert.strictEqual(yield* token(idle), second);
      yield* TestClock.adjust("61 seconds");
      assert.isFalse(yield* works(second));
      yield* resume;
      const third = yield* token(idle);
      assert.isTrue(yield* works(third));
      // It keeps them while the process does not let go of it, which is asked again later.
      yield* Ref.set(unload, Effect.die("not unloaded"));
      yield* TestClock.adjust("10 minutes");
      assert.isTrue(yield* works(third));
      yield* Ref.set(unload, Effect.void);
      yield* TestClock.adjust("61 seconds");
      assert.isFalse(yield* works(third));
      yield* resume;
      const last = yield* token(idle);
      assert.isTrue(yield* works(last));
      yield* manager.close(shared);
      assert.isFalse(yield* works(last));
    }).pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 60_000,
          beforeUnload: Effect.flatten(Ref.get(unload)),
        }),
      ),
    );
  }).pipe(Effect.scoped),
);

it.effect(
  "ProviderSessionManagerV2 ends a chat's tools when idle after its turn's start is cut",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const begun = yield* Ref.make(false);
      yield* Effect.gen(function* () {
        const { thread, session, open, token, works, providerThread, workingThread } =
          yield* toolCredentials;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const shared = session("shared");
        const other = yield* workingThread(shared);
        let steps = 0;
        for (; !(yield* Ref.get(begun)); steps += 1) {
          const threadId = yield* thread(`start-cut-${steps}`);
          const runtime = yield* open(threadId, shared);
          const native = providerThread(threadId, shared);
          yield* runtime.resumeThread({ threadId, providerThread: native });
          const runId = idAllocator.derive.run({ threadId, ordinal: 1 });
          const startTurn = runtime.startTurn({
            appThread: (yield* projectionStore.getThreadProjection(threadId)).thread,
            threadId,
            runId,
            runOrdinal: 1,
            providerTurnOrdinal: 1,
            attemptId: idAllocator.derive.runAttempt({ runId, attemptOrdinal: 1 }),
            rootNodeId: idAllocator.derive.rootNode({ runId }),
            providerThread: native,
            message: {
              createdBy: "user",
              creationSource: "web",
              messageId: yield* idAllocator.allocate.message({ threadId, ordinal: 1 }),
              text: "turn",
              attachments: [],
            },
            modelSelection,
            runtimePolicy,
          });
          yield* cutAfter(startTurn, steps);
          yield* TestClock.adjust("61 seconds");
          for (let wait = 0; wait < 5_000 && (yield* token(threadId)) !== ""; wait += 1) {
            yield* Effect.yieldNow;
          }
          assert.strictEqual(yield* token(threadId), "", `after ${steps} steps`);
        }
        assert.isAbove(steps, 20);
        assert.isTrue(yield* works(yield* token(other)));
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 60_000,
            startTurn: Ref.set(begun, true).pipe(Effect.andThen(Effect.never)),
          }),
        ),
      );
    }).pipe(Effect.scoped),
);

it.effect.each(["working", "not unloaded", "never loaded"] as const)(
  "ProviderSessionManagerV2 ends a chat's tools some time after it left its process (%s)",
  (kind) =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const working = yield* Ref.make(false);
      const unload = yield* Ref.make<Effect.Effect<void>>(Effect.void);
      yield* Effect.gen(function* () {
        const { manager, thread, session, open, token, works, providerThread, workingThread } =
          yield* toolCredentials;
        const shared = session("shared");
        // The chat that started the process, and then failed to begin its turn.
        const unused = yield* thread("unused");
        yield* open(unused, shared);
        const unusedToken = yield* token(unused);
        const other = yield* workingThread(shared);
        const left = yield* thread("left");
        const runtime = yield* open(left, shared);
        if (kind !== "never loaded") {
          yield* runtime.resumeThread({
            threadId: left,
            providerThread: providerThread(left, shared),
          });
        }
        const leftToken = yield* token(left);
        if (kind === "working") yield* Ref.set(working, true);
        if (kind === "not unloaded") yield* Ref.set(unload, Effect.die("not unloaded"));
        const detach = manager.detach({ providerSessionId: shared, threadId: left });
        yield* detach;
        yield* TestClock.adjust("50 seconds");
        assert.isTrue(yield* works(leftToken));
        // Back in time, it finds them as they were, and leaves again.
        yield* open(left, shared);
        assert.strictEqual(yield* token(left), leftToken);
        yield* detach;
        yield* TestClock.adjust("50 seconds");
        assert.isTrue(yield* works(leftToken));
        if (kind !== "never loaded") {
          yield* TestClock.adjust("3 days");
          assert.isTrue(yield* works(leftToken));
        }
        yield* Ref.set(working, false);
        yield* Ref.set(unload, Effect.void);
        yield* TestClock.adjust("61 seconds");
        assert.isFalse(yield* works(leftToken));
        assert.isFalse(yield* works(unusedToken));
        assert.isTrue(yield* works(yield* token(other)));
        assert.isTrue(yield* manager.isLive(shared));

        // Back once more, it gets new ones. A start that ends there does not keep them.
        yield* open(left, shared);
        const back = yield* token(left);
        assert.isTrue(yield* works(back));
        yield* TestClock.adjust("61 seconds");
        assert.isFalse(yield* works(back));
        yield* open(left, shared);
        assert.isTrue(yield* works(yield* token(left)));
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 60_000,
            hasPendingBackgroundWorkForThread: Ref.get(working),
            beforeUnload: Effect.flatten(Ref.get(unload)),
          }),
        ),
      );
    }).pipe(Effect.scoped),
);

it.effect("ProviderSessionManagerV2 ends a token after a day only when no session has it", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    yield* Effect.gen(function* () {
      const { thread, session, token, works, workingThread } = yield* toolCredentials;
      const registry = yield* McpSessionRegistry.McpSessionRegistry;
      // One no session knows of, however that came to be, of the same chat or another.
      const forgotten = (threadId: ThreadId) =>
        registry.issue({ threadId, providerInstanceId: modelSelection.instanceId }).pipe(
          Effect.map(({ config }) => config.authorizationHeader.replace(/^Bearer /, "")),
          Effect.tap((leaked) => Effect.map(works(leaked), (alive) => assert.isTrue(alive))),
        );
      yield* TestClock.setTime(Date.UTC(2026, 0, 10));
      const threadId = yield* workingThread(session("shared"));
      const working = yield* token(threadId);
      const other = yield* thread("other");

      // A laptop asleep for three days, and a clock set back by a week.
      for (const time of [Date.UTC(2026, 0, 13), Date.UTC(2026, 0, 6)]) {
        const leaked = [yield* forgotten(threadId), yield* forgotten(other)];
        yield* TestClock.setTime(time);
        assert.isTrue(yield* works(working));
        for (const old of leaked) assert.isFalse(yield* works(old));
      }
      const leaked = yield* forgotten(other);
      yield* TestClock.adjust("23 hours");
      assert.isTrue(yield* works(leaked));
      yield* TestClock.adjust("25 hours");
      assert.isFalse(yield* works(leaked));
      assert.isTrue(yield* works(working));
    }).pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 60_000 })));
  }).pipe(Effect.scoped),
);

/**
 * Harsher than the above: starts and detaches cut at any step, settings that change, and idle
 * windows, beside a chat that keeps each shared process going.
 */
const playToolCredentialsWithCuts = (
  seed: number,
  capabilities: OrchestrationV2ProviderCapabilities,
) =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const settings = yield* ServerSettings.ServerSettingsService.pipe(
      Effect.provide(ServerSettings.layerTest()),
    );
    let random = seed;
    const pick = (below: number) => {
      random = (Math.imul(random ^ (random >>> 15), 1 | random) + 0x6d2b79f5) | 0;
      return ((random ^ (random >>> 14)) >>> 0) % below;
    };
    const shared = capabilities.sessions.supportsMultipleProviderThreadsPerSession;
    yield* Effect.gen(function* () {
      const { manager, thread, session, token, works, workingThread, ...credentials } =
        yield* toolCredentials;
      const registry = yield* McpSessionRegistry.McpSessionRegistry;
      const { issue } = registry;
      const issued = new Map<ThreadId, Array<string>>();
      Object.assign(registry, {
        issue: (request: McpSessionRegistry.McpCredentialRequest) =>
          issue(request).pipe(
            Effect.tap(({ config }) =>
              Effect.sync(() => {
                const tokens = issued.get(config.threadId) ?? [];
                tokens.push(config.authorizationHeader.replace(/^Bearer /, ""));
                issued.set(config.threadId, tokens);
              }),
            ),
          ),
      });
      const alive = (threadId: ThreadId) => Effect.filter(issued.get(threadId) ?? [], works);
      // A session that ends does so on its own, also when who ended it was cut.
      const aliveOnce = Effect.fnUntraced(function* (threadId: ThreadId, expected: number) {
        let count = (yield* alive(threadId)).length;
        for (let wait = 0; wait < 5_000 && count > expected; wait += 1) {
          yield* Effect.yieldNow;
          count = (yield* alive(threadId)).length;
        }
        return count;
      });
      const open = (threadId: ThreadId, providerSessionId: ProviderSessionId) =>
        credentials.open(threadId, providerSessionId).pipe(
          Effect.tap((runtime) =>
            shared
              ? runtime.resumeThread({
                  threadId,
                  providerThread: credentials.providerThread(threadId, providerSessionId),
                })
              : Effect.void,
          ),
          Effect.asVoid,
        );
      const threads = yield* Effect.forEach(["a", "b"], thread);
      const sessionsOf = (index: number) =>
        [0, 1].map((n) => session(shared ? `cuts-${n}` : `cuts-${index}-${n}`));
      const step = Effect.gen(function* () {
        const index = pick(threads.length);
        const threadId = threads[index]!;
        const providerSessionId = sessionsOf(index)[pick(2)]!;
        const detach = manager.detach({
          providerSessionId,
          threadId,
          revokeMcpCredential: pick(3) === 0,
        });
        switch (pick(8)) {
          case 0:
            return yield* manager.close(providerSessionId);
          case 1:
            return yield* detach;
          case 2:
            yield* cutAfter(detach, pick(500));
            return;
          case 3:
            yield* settings.updateSettings({ enableAgentBrowserAccess: pick(2) === 0 });
            return;
          case 4:
          case 5:
            yield* cutAfter(open(threadId, providerSessionId), pick(shared ? 900 : 600));
            return;
          default:
            yield* pick(2) === 0
              ? open(threadId, providerSessionId)
              : open(threadId, providerSessionId).pipe(stepByStep);
        }
      });
      for (let round = 0; round < 10; round += 1) {
        const at = `seed ${seed} round ${round}`;
        yield* Effect.forEach(
          Array.from({ length: 1 + pick(4) }),
          () =>
            Effect.forEach(Array.from({ length: pick(300) }), () => Effect.yieldNow, {
              discard: true,
            }).pipe(Effect.andThen(step), Effect.exit),
          { concurrency: "unbounded", discard: true },
        );
        for (const [index, threadId] of threads.entries()) {
          const live = (yield* Effect.filter(sessionsOf(index), manager.isLive)).length;
          assert.isAtMost(yield* aliveOnce(threadId, live), live, at);
        }
        // Whatever happened, the chat's next turn has working tools, and nobody else's end them.
        const index = pick(threads.length);
        const [first, second] = [threads[index]!, threads[1 - index]!];
        yield* open(first, sessionsOf(index)[pick(2)]!);
        const firstToken = yield* token(first);
        assert.isTrue(yield* works(firstToken), at);
        yield* open(second, sessionsOf(1 - index)[pick(2)]!);
        assert.isTrue(yield* works(yield* token(second)), at);
        assert.isTrue(yield* works(firstToken), at);
        if (pick(2) === 0) continue;
        // Idle, no chat keeps any, though its shared process goes on.
        if (shared) {
          yield* Effect.forEach(
            sessionsOf(0),
            (providerSessionId, n) =>
              Effect.gen(function* () {
                const threadId = ThreadId.make(`thread-tool-credential-working`);
                if (n === 0 || (yield* manager.isLive(providerSessionId))) {
                  yield* workingThread(providerSessionId);
                  assert.isTrue(yield* works(yield* token(threadId)), at);
                }
              }),
            { discard: true },
          );
        }
        yield* TestClock.adjust("61 seconds");
        yield* TestClock.adjust("61 seconds");
        for (const threadId of threads) {
          assert.strictEqual(yield* aliveOnce(threadId, 0), 0, `${at} idle`);
        }
        if (shared) {
          for (const providerSessionId of sessionsOf(0)) yield* manager.close(providerSessionId);
        }
      }
      yield* Effect.forEach(
        new Set(threads.flatMap((_, index) => sessionsOf(index))),
        manager.close,
        { discard: true },
      );
      for (const threadId of issued.keys())
        assert.deepEqual(yield* alive(threadId), [], `seed ${seed}`);
      const running = Effect.map(
        Ref.get(state),
        ({ openCount, closeCount }) => openCount - closeCount,
      );
      for (let wait = 0; wait < 5_000 && (yield* running) > 0; wait += 1) yield* Effect.yieldNow;
      assert.isAtMost(yield* running, 0, `seed ${seed}: a program was left running`);
    }).pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 60_000,
          capabilities,
          spawnBeforeOpen: true,
          serverSettingsLayer: Layer.succeed(ServerSettings.ServerSettingsService, settings),
        }),
      ),
    );
  }).pipe(Effect.scoped);

it.effect("ProviderSessionManagerV2 leaves no working credential behind when cut anywhere", () =>
  Effect.forEach(
    // Each failed before sign-ins ended in one go, and with the last thing that uses them.
    [1, 15, 21, 2, 12, 22],
    (seed) =>
      playToolCredentialsWithCuts(seed, seed % 2 === 0 ? CodexCapabilities : ExclusiveCapabilities),
    { discard: true },
  ),
);

/**
 * Two chats on a shared program that behaves as Codex does: a thread it has loaded keeps the token
 * it was loaded with, and so does a subagent, until each is unloaded. Whatever is cut, everything a
 * chat can still use there has a token that works, and an idle chat leaves nothing.
 */
const playLoadedThreads = (seed: number) =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    let random = seed;
    const pick = (below: number) => {
      random = (Math.imul(random ^ (random >>> 15), 1 | random) + 0x6d2b79f5) | 0;
      return ((random ^ (random >>> 14)) >>> 0) % below;
    };
    interface Loaded {
      readonly providerThread: OrchestrationV2ProviderThread;
      readonly owner: ThreadId;
      readonly token: string;
    }
    const program = new Map<string, Loaded>();
    const issued = new Map<ThreadId, Array<string>>();
    const runtimeOverrides: Partial<ProviderAdapter.ProviderAdapterV2SessionRuntime> = {};
    let refuses = false;
    let made = 0;
    yield* Effect.gen(function* () {
      const { manager, thread, session, open, works, workingThread, ...credentials } =
        yield* toolCredentials;
      const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
      const registry = yield* McpSessionRegistry.McpSessionRegistry;
      const { issue } = registry;
      Object.assign(registry, {
        issue: (request: McpSessionRegistry.McpCredentialRequest) =>
          issue(request).pipe(
            Effect.tap(({ config }) =>
              Effect.sync(() => {
                const tokens = issued.get(config.threadId) ?? [];
                tokens.push(config.authorizationHeader.replace(/^Bearer /, ""));
                issued.set(config.threadId, tokens);
              }),
            ),
          ),
      });
      const shared = session("loaded");
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const chats = yield* Effect.forEach(["a", "b"], (name) =>
        Effect.gen(function* () {
          const threadId = yield* thread(name);
          return {
            threadId,
            known: [credentials.providerThread(threadId, shared)],
            // The server runs what it does to one chat one after the other.
            turn: yield* Semaphore.make(1),
          };
        }),
      );
      const pause = Effect.suspend(() =>
        Effect.forEach(Array.from({ length: pick(4) }), () => Effect.yieldNow, { discard: true }),
      );
      const loads = (providerThread: OrchestrationV2ProviderThread) =>
        Effect.gen(function* () {
          const nativeId = providerThread.nativeThreadRef!.nativeId!;
          const owner = providerThread.appThreadId!;
          yield* pause;
          const config = yield* mcpSessions.read(owner);
          const token = config?.authorizationHeader.replace(/^Bearer /, "") ?? "";
          if (!program.has(nativeId)) program.set(nativeId, { providerThread, owner, token });
          yield* pause;
          return providerThread;
        });
      const fresh = (threadId: ThreadId) =>
        anotherThread(credentials.providerThread(threadId, shared), `made-${(made += 1)}`).pipe(
          Effect.provideService(IdAllocator.IdAllocatorV2, idAllocator),
          Effect.flatMap(loads),
        );
      Object.assign(runtimeOverrides, {
        ensureThread: ({ threadId }) => fresh(threadId),
        resumeThread: ({ providerThread }) => loads(providerThread),
        rollbackThread: ({ providerThread }) =>
          fresh(providerThread.appThreadId!).pipe(
            Effect.map((copy) => ({ providerThread: copy, messages: [], runtimeRequests: [] })),
          ),
        unloadThread: ({ providerThread }) =>
          pause.pipe(
            Effect.andThen(
              Effect.suspend(() => {
                if (refuses) return Effect.die("not unloaded");
                program.delete(providerThread.nativeThreadRef!.nativeId!);
                return Effect.void;
              }),
            ),
          ),
        loadedSubagents: (threadId) =>
          Effect.sync(() =>
            [...program.values()].flatMap(({ owner, providerThread }) =>
              owner === threadId && providerThread.appThreadId !== threadId ? [providerThread] : [],
            ),
          ),
      } satisfies Partial<ProviderAdapter.ProviderAdapterV2SessionRuntime>);

      // Another chat keeps the program going.
      const working = yield* workingThread(shared);
      program.clear();

      const idleWindows = Effect.gen(function* () {
        // In steps, or the time an unload may take is over before it runs.
        for (let passed = 0; passed < 240; passed += 5) {
          yield* TestClock.adjust("5 seconds");
          for (let wait = 0; wait < 50; wait += 1) yield* Effect.yieldNow;
        }
      });
      /** A side chat of each chat, in a program of its own, with the token it was given. */
      const sideChats = new Map<ThreadId, { scope: Scope.Closeable; token: string }>();
      const closeSideChat = (threadId: ThreadId) =>
        Effect.suspend(() => {
          const open = sideChats.get(threadId);
          sideChats.delete(threadId);
          return open === undefined ? Effect.void : Scope.close(open.scope, Exit.void);
        });
      const step = Effect.gen(function* () {
        const { threadId, known, turn } = chats[pick(2)]!;
        const native = known[pick(known.length)]!;
        const chat = { threadId, modelSelection, runtimePolicy };
        const use = Effect.gen(function* () {
          const runtime = yield* open(threadId, shared);
          switch (pick(5)) {
            case 0:
              return;
            case 1:
              known.push(
                yield* runtime.ensureThread({ ...chat, providerSessionId: shared, title: "New" }),
              );
              return;
            case 2: {
              const { providerThread } = yield* runtime.rollbackThread({
                ...chat,
                providerThread: native,
                target: {
                  type: "thread_start",
                  checkpointId: CheckpointId.make("checkpoint:tool-credential"),
                  appRunOrdinal: 0,
                },
                providerThreadTurns: [],
              });
              known.push(providerThread);
              return;
            }
            default: {
              yield* runtime.resumeThread({ threadId, providerThread: native });
              const lead = program.get(native.nativeThreadRef!.nativeId!);
              if (lead === undefined || pick(3) > 0) return;
              const child = ThreadId.make(`${threadId}-subagent-${(made += 1)}`);
              program.set(`native-${child}`, {
                ...lead,
                providerThread: credentials.providerThread(child, shared),
              });
            }
          }
        });
        const leave = manager.detach({ providerSessionId: shared, threadId });
        switch (pick(8)) {
          case 7: {
            // Not one after the other with the chat's turns.
            if (sideChats.has(threadId)) return yield* closeSideChat(threadId);
            const sideChat = { scope: yield* Scope.make(), token: "" };
            sideChats.set(threadId, sideChat);
            yield* manager.holdThread!({ threadId, providerSessionId: shared }).pipe(
              Scope.provide(sideChat.scope),
            );
            sideChat.token = yield* credentials.token(threadId);
            return;
          }
          case 0:
            return yield* turn.withPermits(1)(leave);
          case 1:
            yield* turn.withPermits(1)(cutAfter(leave, pick(500)));
            return;
          case 2:
            refuses = pick(2) === 0;
            return;
          case 3:
            return yield* TestClock.adjust(`${1 + pick(70)} seconds`);
          case 4:
            yield* turn.withPermits(1)(cutAfter(use, pick(900)));
            return;
          default:
            return yield* turn.withPermits(1)(use);
        }
      });
      for (let round = 0; round < 25; round += 1) {
        const at = `seed ${seed} round ${round}`;
        yield* Effect.forEach(
          Array.from({ length: 1 + pick(3) }),
          () =>
            Effect.forEach(Array.from({ length: pick(200) }), () => Effect.yieldNow, {
              discard: true,
            }).pipe(Effect.andThen(step)),
          { concurrency: "unbounded", discard: true },
        );
        const usable = new Set(
          chats.flatMap(({ known }) => known.map((native) => native.nativeThreadRef!.nativeId!)),
        );
        for (const [nativeId, { providerThread, owner, token }] of program) {
          // One whose start was cut before anybody learned of it is never used.
          if (!usable.has(nativeId) && providerThread.appThreadId === owner) {
            program.delete(nativeId);
            continue;
          }
          assert.isTrue(yield* works(token), `${at}: ${nativeId}`);
        }
        for (const [threadId, { token }] of sideChats) {
          if (token !== "") assert.isTrue(yield* works(token), `${at}: side chat of ${threadId}`);
        }
        if (pick(4) > 0) continue;
        for (const { threadId } of chats) yield* closeSideChat(threadId);
        refuses = false;
        yield* idleWindows;
        const idle = [...program.values()].filter(
          ({ owner, providerThread }) => providerThread.appThreadId === owner,
        );
        assert.deepEqual(idle, [], `${at}: idle`);
        for (const { threadId } of chats) {
          // An idle chat's subagents stay for it, with its tools. Once it left, they go too.
          yield* manager.detach({ providerSessionId: shared, threadId });
        }
        yield* idleWindows;
        assert.deepEqual([...program.keys()], [], `${at}: left`);
        for (const { threadId } of chats) {
          for (const old of issued.get(threadId) ?? []) {
            assert.isUndefined(yield* registry.resolve(old), `${at}: left`);
          }
        }
        assert.isTrue(yield* works(yield* credentials.token(working)), at);
      }
    }).pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 60_000, runtime: runtimeOverrides })));
  }).pipe(Effect.scoped);

it.effect("ProviderSessionManagerV2 keeps the tools of what a program has loaded, no longer", () =>
  Effect.forEach([1, 2, 3, 4, 5, 6], playLoadedThreads, { discard: true }),
);

/** Random opens, stops, detaches and interrupts on three chats, checked after every round. */
const playToolCredentials = (seed: number, capabilities: OrchestrationV2ProviderCapabilities) =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const storage = yield* Ref.make<Effect.Effect<void>>(Effect.void);
    let random = seed;
    const pick = (below: number) => {
      random = (Math.imul(random ^ (random >>> 15), 1 | random) + 0x6d2b79f5) | 0;
      return ((random ^ (random >>> 14)) >>> 0) % below;
    };
    const pause = (most: number) =>
      Effect.suspend(() =>
        Effect.forEach(Array.from({ length: pick(most) }), () => Effect.yieldNow, {
          discard: true,
        }),
      );
    const shared = capabilities.sessions.supportsMultipleProviderThreadsPerSession;
    yield* Effect.gen(function* () {
      const { manager, thread, session, token, works, ...credentials } = yield* toolCredentials;
      // On a shared process the chat is loaded too, so a detach unloads it.
      const open = (threadId: ThreadId, providerSessionId: ProviderSessionId) =>
        credentials.open(threadId, providerSessionId).pipe(
          Effect.tap((runtime) =>
            shared
              ? runtime.resumeThread({
                  threadId,
                  providerThread: credentials.providerThread(threadId, providerSessionId),
                })
              : Effect.void,
          ),
        );
      const registry = yield* McpSessionRegistry.McpSessionRegistry;
      const issue = registry.issue;
      const issued: Array<{ readonly threadId: ThreadId; readonly token: string }> = [];
      // Every credential counts, also one whose session never started.
      Object.assign(registry, {
        issue: (request: McpSessionRegistry.McpCredentialRequest) =>
          issue(request).pipe(
            Effect.tap(({ config }) =>
              Effect.sync(() =>
                issued.push({
                  threadId: config.threadId,
                  token: config.authorizationHeader.replace(/^Bearer /, ""),
                }),
              ),
            ),
          ),
      });
      const threads = yield* Effect.forEach(["a", "b", "c"], thread);
      const sessionFor = (index: number, n: number) =>
        session(shared ? `play-${n}` : `play-${index}-${n}`);
      const sessions = threads.flatMap((_, index) => [0, 1].map((n) => sessionFor(index, n)));
      const step = Effect.suspend(() => {
        const index = pick(threads.length);
        const threadId = threads[index]!;
        const providerSessionId = sessionFor(index, pick(2));
        const action = pick(6);
        if (action === 0) return manager.close(providerSessionId);
        if (action === 1) return manager.detach({ providerSessionId, threadId });
        if (action > 3) return open(threadId, providerSessionId).pipe(Effect.asVoid);
        return Effect.gen(function* () {
          const opening = yield* open(threadId, providerSessionId).pipe(
            Effect.forkChild({ startImmediately: true }),
          );
          yield* pause(400);
          yield* Fiber.interrupt(opening);
        });
      });
      for (let round = 0; round < 12; round += 1) {
        yield* Effect.forEach(
          Array.from({ length: 1 + pick(4) }),
          () => pause(200).pipe(Effect.andThen(step), Effect.exit),
          { concurrency: "unbounded", discard: true },
        );
        for (const [index, threadId] of threads.entries()) {
          const current = yield* token(threadId);
          const alive: Array<string> = [];
          for (const entry of issued) {
            if (entry.threadId === threadId && (yield* works(entry.token))) alive.push(entry.token);
          }
          assert.deepEqual(alive, current === "" ? [] : [current], `seed ${seed} round ${round}`);
          const live = yield* Effect.filter(
            shared ? sessions : [sessionFor(index, 0), sessionFor(index, 1)],
            manager.isLive,
          );
          if (live.length === 0) assert.deepEqual(alive, [], `seed ${seed} round ${round}`);
        }
        // Whatever happened, the chat's next turn has working tools.
        const index = pick(threads.length);
        yield* open(threads[index]!, sessionFor(index, pick(2)));
        assert.isTrue(yield* works(yield* token(threads[index]!)), `seed ${seed} round ${round}`);
        // An archived chat has none, whatever runs.
        if (pick(4) === 0) {
          yield* Effect.forEach(
            new Set([sessionFor(index, 0), sessionFor(index, 1)]),
            (providerSessionId) =>
              manager.detach({
                providerSessionId,
                threadId: threads[index]!,
                revokeMcpCredential: true,
              }),
            { discard: true },
          );
          for (const entry of issued) {
            if (entry.threadId === threads[index]) assert.isFalse(yield* works(entry.token));
          }
        }
      }
      // Signed out or archived amid all this, nothing that began before goes on. Storage can be
      // away meanwhile, which holds up what was starting or ending, but not this.
      const running = Effect.map(
        Ref.get(state),
        ({ startCount, closeCount }) => startCount - closeCount,
      );
      for (let round = 0; round < 8; round += 1) {
        const at = `seed ${seed} end ${round}`;
        const back = yield* Deferred.make<void>();
        if (pick(2) === 0) yield* Ref.set(storage, Deferred.await(back));
        const steps = yield* Effect.forEach(Array.from({ length: 1 + pick(4) }), () =>
          step.pipe(Effect.exit, Effect.forkChild({ startImmediately: true })),
        );
        yield* pause(400);
        if (pick(3) > 0) {
          yield* manager.closeInstance(modelSelection.instanceId);
          const { startCount } = yield* Ref.get(state);
          assert.strictEqual(yield* running, 0, `${at}: a program goes on after the sign-out`);
          for (const entry of issued) assert.isFalse(yield* works(entry.token), at);
          yield* Deferred.succeed(back, undefined);
          yield* Fiber.awaitAll(steps);
          assert.strictEqual(
            (yield* Ref.get(state)).startCount,
            startCount,
            `${at}: one started after it`,
          );
          assert.deepEqual(yield* Effect.filter(sessions, manager.isLive), [], at);
        } else {
          yield* Deferred.succeed(back, undefined);
          const index = pick(threads.length);
          const threadId = threads[index]!;
          const own = [sessionFor(index, 0), sessionFor(index, 1)];
          yield* saveChatAs(threadId, "thread.archived");
          yield* Effect.forEach(
            own,
            (providerSessionId) =>
              manager.detach({ providerSessionId, threadId, revokeMcpCredential: true }),
            { discard: true },
          );
          const live = shared ? [] : yield* Effect.filter(own, manager.isLive);
          assert.deepEqual(live, [], `${at}: the archived chat's program goes on`);
          yield* Fiber.awaitAll(steps);
          assert.deepEqual(shared ? [] : yield* Effect.filter(own, manager.isLive), [], at);
          for (const entry of issued) {
            if (entry.threadId === threadId) assert.isFalse(yield* works(entry.token), at);
          }
          yield* saveChatAs(threadId, "thread.unarchived");
        }
        yield* Ref.set(storage, Effect.void);
      }
      yield* Effect.forEach(new Set(sessions), manager.close, { discard: true });
      for (const entry of issued) assert.isFalse(yield* works(entry.token), `seed ${seed} end`);
      assert.isAbove(issued.length, 0);
      assert.strictEqual(yield* running, 0, `seed ${seed}: a program was left running`);
    }).pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 60_000,
          capabilities,
          spawnBeforeOpen: true,
          beforeOpen: () => pause(200),
          beforeWrite: Effect.flatten(Ref.get(storage)),
        }),
      ),
    );
  });

it.effect("ProviderSessionManagerV2 leaves no working credential behind in random play", () =>
  Effect.forEach(
    // 43 and 49 failed before a credential was revoked by whoever lets go of it last.
    [43, 49, 2, 4, 6, 8],
    (seed) => playToolCredentials(seed, seed % 2 === 0 ? CodexCapabilities : ExclusiveCapabilities),
    { discard: true },
  ),
);
