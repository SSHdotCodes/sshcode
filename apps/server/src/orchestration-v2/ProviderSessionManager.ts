import { AgentScope } from "@t3tools/shared/AgentScope";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import {
  CommandId,
  isOrchestrationV2WorkActive,
  ModelSelection,
  OrchestrationV2DomainEvent,
  OrchestrationV2AppThread,
  OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadShell,
  OrchestrationV2RuntimeRequest,
  type ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ThreadId,
  type OrchestrationV2TurnItem,
  type ProviderThreadId,
  type ResolvedMcpServer,
  type ProviderTurnId,
  type RunId,
  type ServerSettings as ServerSettingsValue,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FiberSet from "effect/FiberSet";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import { ChildProcessSpawner } from "effect/process";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { modelSelectionsEqual } from "@t3tools/shared/model";

import { normalizeModelMetricLabel } from "../observability/Attributes.ts";
import {
  providerSessionsTotal,
  providerTurnDuration,
  providerTurnsTotal,
  withMetrics,
} from "../observability/Metrics.ts";
import { ProviderWorkspaceMissingError } from "../provider/Errors.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import {
  EMPTY_MCP_PROVIDER_SESSION_TOOLS,
  type LeftOutMcpServer,
  type McpProviderSessionConfig,
  type McpProviderSessionTools,
} from "@t3tools/provider-core/server/mcpSession";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  agentTools,
  resolveAgentTools,
  providerReadsSkillSwitches,
} from "../mcp/resolveAgentTools.ts";
import * as CommandRelay from "../mcp/CommandRelay.ts";
import {
  environmentReferenceNames,
  expandEnvironmentReferences,
  missingMcpReferenceWarnings,
} from "../mcp/mcpEnvironmentReferences.ts";
import { loginShellEnvironmentCache, LOGIN_SHELL_CACHE_PERIOD_MS } from "../os-jank.ts";
import * as Path from "effect/Path";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import { privateToolChat } from "../bots/botsRuntime.ts";
import { connectedMcpServers, missingKeyReasons } from "../secrets/ConnectedTools.ts";
import * as ApiKeyStore from "../secrets/ApiKeyStore.ts";

import * as ServerSettings from "../serverSettings.ts";
import * as SharedSkills from "../sharedSkills/SharedSkills.ts";
import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import { ProviderStorageRetry } from "../persistence/retrySqliteFull.ts";
import { exceededDispatchModeLimit } from "./DispatchModeLimit.ts";
import * as EventSink from "./EventSink.ts";
import * as CommandOutputHub from "./CommandOutputHub.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderEventIngestor from "./ProviderEventIngestor.ts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import {
  makeProviderFailure,
  PROVIDER_EVENT_QUEUE_FULL,
  PROVIDER_EVENT_STREAM_ENDED,
  RUNTIME_MODE_CHANGED,
  SELECTION_CHANGED,
} from "@t3tools/provider-core/server/failure";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import {
  endOrphanedNativeSubagent,
  endRunlessRootTurns,
} from "@t3tools/provider-core/server/subagentProjection";
import {
  awaitingProviderThreadId,
  cancelledRosterTaskWork,
  cancelledTurnItemWork,
  isAwaitedWork,
  latestStartedRun,
  mergeRestartCancelledBackgroundWork,
  withDriverShellWake,
} from "./RestartBackgroundNote.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ClaudeKeepWarm from "./ClaudeKeepWarm.ts";
import * as ClaudeTimers from "./ClaudeTimers.ts";
import { readClaudeKeepWarmRestore } from "./ClaudeKeepWarmRestore.ts";
import { appendKeepWarmUsageRows } from "./ClaudeKeepWarmUsageLog.ts";
import * as RuntimePolicy from "./RuntimePolicy.ts";
import * as ServerConfig from "../config.ts";
import { forkParked } from "../serverActivation.ts";
import { makeMemoryPressureReader, type MemoryPressureReading } from "../process/memoryPressure.ts";

const encodeUsageRow = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const DEFAULT_IDLE_TIMEOUT_MS = 30 * 60 * 1000;
const DEFAULT_SUBAGENT_IDLE_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_MEMORY_PRESSURE_CHECK_INTERVAL_MS = 30 * 1000;
const DEFAULT_MAX_IDLE_PIN_MS = 4 * 60 * 60 * 1000;
const MAX_SILENT_JOB_MS = 24 * 60 * 60 * 1000;
const RELEASE_SCOPE_CLOSE_TIMEOUT_MS = 30 * 1000;
/** For everything around such a close too, for example the stop of a start. */
const PROGRAMS_GONE_TIMEOUT_MS = RELEASE_SCOPE_CLOSE_TIMEOUT_MS + 10 * 1000;
/** A thread that opened a session and began no turn by then has given up. */
const TURN_BEGINS_WITHIN_MS = 60 * 1000;

type SilentJobs = Pick<LiveSessionEntry, "openGeneration" | "lastProviderActivityAtMs"> & {
  readonly jobCount: number;
  readonly oldestJobAgeMs: number;
};

const busyTurnPrefix = (providerThreadId: ProviderThreadId) => `${providerThreadId}#`;
/** The identity a turn's start and its `turn.terminal` share. */
const busyTurnKey = (providerThreadId: ProviderThreadId, runOrdinal: number) =>
  `${busyTurnPrefix(providerThreadId)}${runOrdinal}`;
const UNLOAD_THREAD_TIMEOUT_MS = 10 * 1000;
// Providers can announce a retry and never resume. Longer than any adapter's own stall handling.
const PROVIDER_RETRY_STALL_TIMEOUT = Duration.minutes(15);
type ProviderErrorItem = Extract<OrchestrationV2TurnItem, { readonly type: "error" }>;
type ProviderRetryItem = ProviderErrorItem & {
  readonly providerTurnId: ProviderTurnId;
  readonly providerThreadId: ProviderThreadId;
  readonly retry: NonNullable<ProviderErrorItem["retry"]>;
};

export const ProviderSessionReleaseReason = Schema.Literals([
  "idle_timeout",
  "runtime_error",
  "manual_shutdown",
  "server_shutdown",
]);
export type ProviderSessionReleaseReason = typeof ProviderSessionReleaseReason.Type;

// Keep these filters together so the projection can use its active-work index.
const releasedWorkItemTypes: ReadonlyArray<OrchestrationV2TurnItem["type"]> = [
  "command_execution",
  "dynamic_tool",
  "subagent",
];
const activeTurnItemStatuses: ReadonlyArray<OrchestrationV2TurnItem["status"]> = [
  "pending",
  "running",
  "waiting",
];

/**
 * ProviderSessionManager owns live session residency: open sessions, idle release,
 * explicit shutdown, and release-on-runtime-failure.
 *
 * It intentionally does not resurrect persisted sessions. Process-loss recovery
 * terminalizes provider-bound work and retires non-replayable effects; a later
 * user command or durable replay-safe operation opens a session lazily.
 */
export class ProviderSessionOpenError extends Schema.TaggedError<ProviderSessionOpenError>()(
  "ProviderSessionOpenError",
  {
    instanceId: ProviderInstanceId,
    providerSessionId: ProviderSessionId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to open provider instance ${this.instanceId} session ${this.providerSessionId}.`;
  }
}

export class ProviderSessionLookupError extends Schema.TaggedError<ProviderSessionLookupError>()(
  "ProviderSessionLookupError",
  {
    providerSessionId: ProviderSessionId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to look up provider session ${this.providerSessionId}.`;
  }
}

export class ProviderSessionCloseError extends Schema.TaggedError<ProviderSessionCloseError>()(
  "ProviderSessionCloseError",
  {
    providerSessionId: ProviderSessionId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to close provider session ${this.providerSessionId}.`;
  }
}

export class ProviderSessionReleaseError extends Schema.TaggedError<ProviderSessionReleaseError>()(
  "ProviderSessionReleaseError",
  {
    providerSessionId: ProviderSessionId,
    reason: ProviderSessionReleaseReason,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to release provider session ${this.providerSessionId}.`;
  }
}

export class ProviderSessionActivityError extends Schema.TaggedError<ProviderSessionActivityError>()(
  "ProviderSessionActivityError",
  {
    providerSessionId: ProviderSessionId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to update provider session activity for ${this.providerSessionId}.`;
  }
}

export const ProviderSessionManagerV2Error = Schema.Union([
  ProviderSessionOpenError,
  ProviderWorkspaceMissingError,
  ProviderSessionLookupError,
  ProviderSessionCloseError,
  ProviderSessionReleaseError,
  ProviderSessionActivityError,
]);
export type ProviderSessionManagerV2Error = typeof ProviderSessionManagerV2Error.Type;

export interface ProviderSessionManagerV2Shape {
  readonly shutdown: Effect.Effect<void>;
  /** The agent programs running in a scope of their own, for what a planned restart can keep. */
  readonly scopedAgents?: Effect.Effect<
    ReadonlyArray<{
      readonly unit: string;
      readonly driver: ProviderDriverKind;
      readonly keepsShellCommands?: boolean;
      readonly instanceId: ProviderInstanceId;
      readonly threadIds: ReadonlySet<ThreadId>;
    }>
  >;
  readonly open: (input: {
    readonly isSubagent?: boolean;
    readonly threadId: ThreadId;
    readonly thread?: OrchestrationV2AppThread;
    readonly providerSessionId: ProviderSessionId;
    readonly modelSelection: ModelSelection;
    readonly runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy;
    readonly resumeFromSession?: OrchestrationV2ProviderSession;
    readonly initialNativeThreadId?: string;
    readonly initialProviderItemIdentityVersion?: 2;
  }) => Effect.Effect<
    ProviderAdapter.ProviderAdapterV2SessionRuntime,
    ProviderSessionManagerV2Error
  >;
  readonly get: (
    providerSessionId: ProviderSessionId,
  ) => Effect.Effect<
    Option.Option<ProviderAdapter.ProviderAdapterV2SessionRuntime>,
    ProviderSessionManagerV2Error
  >;
  /**
   * Keeps an idle chat loaded, with its tools, until the scope closes: for what uses them outside
   * its session, such as a side chat. A chat whose tools ended while it was idle gets new ones.
   */
  readonly holdThread?: (input: {
    readonly threadId: ThreadId;
    readonly providerSessionId: ProviderSessionId | null;
  }) => Effect.Effect<void, never, Scope.Scope>;
  /** Whether the session's runtime is running. Unlike `get`, not activity. */
  readonly isLive: (providerSessionId: ProviderSessionId) => Effect.Effect<boolean>;
  readonly close: (
    providerSessionId: ProviderSessionId,
  ) => Effect.Effect<void, ProviderSessionManagerV2Error>;
  /**
   * Ends every program of one provider instance, also one that is starting, and returns once they
   * and their tools are gone. What they leave is saved after that. Fails when one took too long.
   */
  readonly closeInstance: (
    instanceId: ProviderInstanceId,
  ) => Effect.Effect<void, ProviderSessionManagerV2Error>;
  /**
   * Releases the instance's sessions that have no turn in flight, so a changed
   * key or variable reaches the next turn without cutting off running chats.
   * Busy sessions pick it up when they are next released.
   */
  readonly closeIdleInstance?: (
    instanceId: ProviderInstanceId,
  ) => Effect.Effect<void, ProviderSessionManagerV2Error>;
  /** Keep the process while startRootRun captures a baseline and prepares the provider call. */
  readonly holdForTurnStart: <A, E, R>(
    input: {
      readonly providerSessionId: ProviderSessionId;
      readonly providerThreadId: ProviderThreadId;
      readonly runOrdinal: number;
    },
    start: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E, R>;
  readonly release: (input: {
    readonly providerSessionId: ProviderSessionId;
    readonly reason: ProviderSessionReleaseReason;
    readonly detail?: string;
  }) => Effect.Effect<void, ProviderSessionManagerV2Error>;
  /** Confirms scope closure, including an earlier release still closing. */
  readonly releaseConfirmed?: (
    providerSessionId: ProviderSessionId,
    threadId?: ThreadId,
  ) => Effect.Effect<void, ProviderSessionManagerV2Error>;
  readonly detach: (input: {
    readonly providerSessionId: ProviderSessionId;
    readonly threadId: ThreadId;
    readonly detail?: string;
    /**
     * True for terminal detaches (thread archived or deleted): the thread's
     * MCP credentials are revoked immediately instead of surviving for a
     * potential re-attach.
     */
    readonly revokeMcpCredential?: boolean;
  }) => Effect.Effect<void, ProviderSessionManagerV2Error>;
  /**
   * Lets the thread's next open start a fresh process, which resumes the conversation or
   * falls back to a handoff, as changed tools do: true once no process of this session
   * serves the thread. False, changing nothing, while the session can't be replaced
   * without cutting off work (a busy turn or background work) or other threads (a runtime
   * that serves several).
   */
  readonly refreshIfIdle?: (input: {
    readonly providerSessionId: ProviderSessionId;
    readonly threadId: ThreadId;
    readonly detail: string;
  }) => Effect.Effect<boolean, ProviderSessionManagerV2Error>;
}

export class ProviderSessionManagerV2 extends Context.Service<
  ProviderSessionManagerV2,
  ProviderSessionManagerV2Shape
>()("t3/orchestration-v2/ProviderSessionManager/ProviderSessionManagerV2") {}

interface LiveSessionEntry {
  readonly attachedThreadIds: ReadonlySet<ThreadId>;
  readonly loadedProviderThreadKeyByThread: ReadonlyMap<ThreadId, string>;
  readonly toolsFingerprintByThread: ReadonlyMap<ThreadId, string>;
  /**
   * MCP credential session id issued for each attached thread. Revocation on
   * detach/release is scoped to these ids so tearing down a superseded
   * session cannot revoke a replacement session's credential for the same
   * thread (the workspace-handoff sequence opens the replacement before the
   * outbox executes the old session's detach).
   */
  readonly mcpCredentialIdByThread: ReadonlyMap<ThreadId, string>;
  readonly supportsMultipleProviderThreads: boolean;
  readonly runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime;
  readonly exposedRuntime: ProviderAdapter.ProviderAdapterV2SessionRuntime;
  readonly eventSubscribers: ProviderSessionEventSubscribers;
  readonly requestEventPermit: Semaphore.Semaphore;
  readonly scope: Scope.Closeable;
  /** Done once the program had its time to close and its tools ended, before that is saved. */
  readonly closed: Deferred.Deferred<void>;
  readonly openGeneration: symbol;
  readonly idleGeneration: number;
  /**
   * Turns this session is running, keyed by `busyTurnKey`. A turn's start adds
   * it and its `turn.terminal` (or a failed start) removes it, so a turn can
   * only clear itself and the session is idle when the set is empty.
   */
  readonly busyTurns: ReadonlySet<string>;
  /** Server-side probes and idle rescheduling are not provider progress. */
  readonly lastProviderActivityAtMs: number;
  readonly warnedAboutCommands: boolean;
  readonly lastActivityAtMs: number;
  /** Epoch ms of its last turn's start, or of its open before the first. */
  readonly turnBeganAt: number;
  readonly idleFiber: Fiber.Fiber<void, never> | null;
  /** First idle deferral for the current stretch of silent background work. */
  readonly pinnedSinceMs: number | null;
  /** Shared runtimes only: the chats the process can have something of, each with a `watchChat`. */
  readonly chats: Map<ThreadId, SharedChat>;
  /** The machine's address each thread's connection was opened from, to notice that it is dead. */
  readonly internetAddressByThread: Map<ThreadId, string | undefined>;
  /** When each thread opened the session for a turn that has not begun yet. */
  readonly openedAtByThread: Map<ThreadId, number>;
  /** The permission mode the program was started in. */
  readonly runtimeMode: ProviderAdapter.ProviderAdapterV2RuntimePolicy["runtimeMode"];
}

interface SharedChat {
  /**
   * Its own native threads that the process has loaded, by native id. More than one after an undo,
   * or after a start that was stopped before its turn.
   */
  readonly loaded: Map<string, OrchestrationV2ProviderThread>;
  usedAtMs: number;
}

// Retain a bounded FIFO for each run during storage backoff. A stalled run
// must not exhaust the server or stop other threads on the same session.
// Overflow fails the run, so the bound sits far above real traffic: the busiest
// run of 2026-11-17 wrote about 4 events a second, and a storage outage is
// retried for about 90 seconds.
export const PROVIDER_EVENT_SUBSCRIBER_CAPACITY = 8192;
type ProviderSessionEventQueue = Queue.Queue<
  ProviderAdapter.ProviderAdapterV2Event,
  ProviderAdapter.ProviderAdapterV2Error | Cause.Done
>;
type SessionSubscriber = {
  readonly queue: ProviderSessionEventQueue;
  readonly accept: ((event: ProviderAdapter.ProviderAdapterV2Event) => boolean) | undefined;
};
type ProviderSessionEventSubscribers = Ref.Ref<ReadonlyMap<number, SessionSubscriber>>;

export interface ProviderSessionManagerV2LayerOptions {
  readonly idleTimeoutMs?: number;
  /**
   * Minimum idle age before a finished leaf subagent may be released early
   * under real host memory pressure (capped at `idleTimeoutMs`). Without
   * pressure, every chat keeps the full `idleTimeoutMs`.
   */
  readonly subagentIdleTimeoutMs?: number;
  /** How often to check memory pressure while idle leaf subagents exist. */
  readonly memoryPressureCheckIntervalMs?: number;
  /** Optional override for host memory-pressure checks (for tests). */
  readonly readMemoryPressure?: Effect.Effect<MemoryPressureReading | null>;
  /** Optional override for checking whether a chat scope has live processes other than the agent itself. */
  readonly hasExtraLiveProcesses?: (threadId: ThreadId) => Effect.Effect<boolean>;
  /** Cap on idle deferral for work that survives process exit. */
  readonly maxIdlePinMs?: number;
  /** Test replay harnesses can omit T3's MCP server from provider protocol fixtures. */
  readonly configureMcp?: boolean;
}

function releaseStatusFor(
  reason: ProviderSessionReleaseReason,
): OrchestrationV2ProviderSession["status"] {
  return reason === "runtime_error" ? "error" : "stopped";
}

function releasedRuntimeRequestStatusFor(
  reason: ProviderSessionReleaseReason,
): OrchestrationV2RuntimeRequest["status"] {
  return reason === "manual_shutdown" || reason === "server_shutdown" ? "cancelled" : "expired";
}

function sessionKey(providerSessionId: ProviderSessionId): string {
  return String(providerSessionId);
}

/**
 * The session pump persists work that can start without a run subscriber.
 */
function sessionScopedEventThreadId(
  event: ProviderAdapter.ProviderAdapterV2Event,
): ThreadId | undefined {
  switch (event.type) {
    case "provider_thread.updated":
      return event.sessionScoped === true
        ? (event.providerThread.appThreadId ?? undefined)
        : undefined;
    case "runtime_request.updated":
      return event.runtimeRequest.providerTurnId === null ? event.threadId : undefined;
    case "node.updated":
      return event.sessionScoped === true ||
        (event.node.runId === null && event.node.runtimeRequestId !== null)
        ? event.node.threadId
        : undefined;
    case "turn_item.updated":
      return event.sessionScoped === true ||
        (event.turnItem.runId === null &&
          (event.turnItem.type === "approval_request" ||
            event.turnItem.type === "user_input_request"))
        ? event.turnItem.threadId
        : undefined;
    default:
      return undefined;
  }
}

function providerThreadRuntimeKey(
  providerThread: Parameters<
    ProviderAdapter.ProviderAdapterV2SessionRuntime["resumeThread"]
  >[0]["providerThread"],
): string {
  const nativeThreadRef = providerThread.nativeThreadRef;
  return nativeThreadRef === null
    ? String(providerThread.id)
    : `${nativeThreadRef.driver}:${nativeThreadRef.nativeId}`;
}

function providerThreadLoadKey(input: {
  readonly providerThread: Parameters<
    ProviderAdapter.ProviderAdapterV2SessionRuntime["resumeThread"]
  >[0]["providerThread"];
  readonly modelSelection?: ModelSelection;
  readonly runtimePolicy?: ProviderAdapter.ProviderAdapterV2RuntimePolicy;
}): string {
  return JSON.stringify({
    providerThread: providerThreadRuntimeKey(input.providerThread),
    modelSelection: input.modelSelection ?? null,
    runtimePolicy: input.runtimePolicy ?? null,
  });
}

export const layerWithOptions = (
  options: ProviderSessionManagerV2LayerOptions = {},
): Layer.Layer<
  ProviderSessionManagerV2,
  never,
  | CommandOutputHub.CommandOutputHub
  | EventSink.EventSinkV2
  | FileSystem.FileSystem
  | IdAllocator.IdAllocatorV2
  | McpProviderSessions.McpProviderSessions
  | McpSessionRegistry.McpSessionRegistry
  | ProjectionStore.ProjectionStoreV2
  | ProviderEventIngestor.ProviderEventIngestorV2
  | ProviderAdapterRegistry.ProviderAdapterRegistryV2
> =>
  Layer.effect(
    ProviderSessionManagerV2,
    Effect.gen(function* () {
      const registry = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
      const fileSystem = yield* FileSystem.FileSystem;
      const mcpSessionRegistry = yield* McpSessionRegistry.McpSessionRegistry;
      const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
      /**
       * Optional so the many focused tests that assemble this layer by hand do
       * not each need a settings stub; the production composition always
       * provides it. When present, an unreadable settings file withholds
       * browser access rather than granting it — an explicit "off" silently
       * becoming "on" would violate the user's stated choice, whereas the
       * reverse costs an agent one toolset and is visible immediately (#7083).
       */
      const serverSettings = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
      const backgroundCompactionEnabled = Option.isNone(serverSettings)
        ? Effect.succeed(false)
        : serverSettings.value.getSettings.pipe(
            Effect.map((settings) => settings.backgroundCompactionEnabled),
            Effect.orElseSucceed(() => false),
          );
      const projectService = yield* Effect.serviceOption(ProjectService.ProjectService);
      const apiKeys = yield* Effect.serviceOption(ApiKeyStore.ApiKeyStore);
      const commandRelay = yield* Effect.serviceOption(CommandRelay.CommandRelay);
      const claudeTimers = yield* Effect.serviceOption(ClaudeTimers.ClaudeTimers);
      const sharedSkills = yield* Effect.serviceOption(SharedSkills.SharedSkills);
      const readLoginShellVariables = yield* loginShellEnvironmentCache;
      const newlyMissing = missingMcpReferenceWarnings(LOGIN_SHELL_CACHE_PERIOD_MS);
      const withEnvironmentReferences = Effect.fn(
        "ProviderSessionManagerV2.withEnvironmentReferences",
      )(function* (threadId: ThreadId, tools: McpProviderSessionTools) {
        const servers = tools.servers;
        const store = Option.getOrUndefined(apiKeys);
        const owner = privateToolChat(threadId);
        const protect = (resolved: readonly ResolvedMcpServer[]) =>
          Effect.gen(function* () {
            if (!resolved.length || !owner || !store?.peer) return resolved;
            const invocation = yield* resolveSelfInvocation().pipe(Effect.provide(Path.layer));
            return yield* connectedMcpServers(resolved, store, threadId, invocation).pipe(
              Effect.orElseSucceed(() => resolved),
            );
          });
        const names = environmentReferenceNames(servers);
        const withLeftOut = Effect.fnUntraced(function* (
          given: readonly ResolvedMcpServer[],
          leftOut: ReadonlyArray<LeftOutMcpServer>,
        ) {
          const resolved = agentTools(given, tools.disabledSkills);
          if (given.length === servers.length || !owner) return resolved;
          const known = new Set([...given, ...leftOut].map((server) => server.name));
          const others = servers.filter((server) => !known.has(server.name));
          const reasons = others.length
            ? yield* missingKeyReasons(others, store).pipe(
                Effect.orElseSucceed(() => new Map<string, string>()),
              )
            : new Map<string, string>();
          return {
            ...resolved,
            leftOut: [
              ...leftOut,
              ...others.map(({ name }) => ({
                name,
                reason: reasons.get(name) ?? "its key could not be read",
              })),
            ],
          };
        });
        if (names.length === 0) {
          const resolved = yield* protect(servers);
          return resolved === tools.servers ? tools : yield* withLeftOut(resolved, []);
        }
        const environment = yield* HostProcess.Environment;
        const unset = names.filter(
          (name) => !name.startsWith("key:") && environment[name] === undefined,
        );
        const shell: Record<string, string | undefined> =
          unset.length && Option.isSome(spawner)
            ? yield* readLoginShellVariables(unset).pipe(
                Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner.value),
              )
            : {};
        // Keep stored keys out of provider config files. Only an owner-approved
        // binding can consume a reference at launch, never a settings string.
        const existing = expandEnvironmentReferences(servers, (name) =>
          name.startsWith("key:")
            ? "{{" + name.slice(4) + "}}"
            : (environment[name] ?? shell[name]),
        );
        const secured = yield* protect(existing.servers);
        const final = {
          servers: secured.filter(
            (server) =>
              !environmentReferenceNames([server]).some((name) => name.startsWith("key:")),
          ),
          missing: environmentReferenceNames(secured).filter((name) => name.startsWith("key:")),
        };
        const expanded = {
          servers: final.servers,
          missing: [...existing.missing, ...final.missing],
        };
        if (expanded.missing.length > 0) {
          const now = yield* Clock.currentTimeMillis;
          const missing = newlyMissing(expanded.missing, now);
          if (missing.length)
            yield* Effect.logWarning("Left out MCP servers with missing credential references.", {
              threadId,
              missing,
            });
        }
        return yield* withLeftOut(expanded.servers, existing.leftOut);
      });
      const eventSink = yield* EventSink.EventSinkV2;
      const commandOutput = yield* CommandOutputHub.CommandOutputHub;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const providerEventIngestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const agentScope = yield* AgentScope;
      const internetAddress = yield* HostProcess.InternetAddress;
      const networkInterfaces = yield* HostProcess.NetworkInterfaces;
      const supportsDeviceTools = (yield* HostProcess.Platform) === "darwin";
      const agentAccessSettings = Effect.fn("ProviderSessionManagerV2.agentAccessSettings")(
        function* (threadId: ThreadId, driver: string, knownThread?: OrchestrationV2AppThread) {
          if (Option.isNone(serverSettings))
            return {
              browser: true,
              device: false,
              tools: EMPTY_MCP_PROVIDER_SESSION_TOOLS,
            };
          // Claude and Codex leave out the library's own folder, OpenCode only knows names.
          const libraryOff =
            driver === "opencode" && Option.isSome(sharedSkills)
              ? yield* sharedSkills.value.switchedOff
              : [];
          const toolsOf = (settings: ServerSettingsValue, thread: OrchestrationV2AppThread) => {
            const tools = resolveAgentTools(
              settings,
              thread.projectId,
              thread.toolOverrides,
              driver,
            );
            return withEnvironmentReferences(
              thread.id,
              libraryOff.length === 0
                ? tools
                : agentTools(tools.servers, [...tools.disabledSkills, ...libraryOff]),
            );
          };
          return yield* Effect.gen(function* () {
            const settings = yield* serverSettings.value.getSettings;
            const thread = knownThread ?? (yield* projectionStore.getThread(threadId));
            const entries = Object.values(settings.projectSettingsOverrides);
            const browserOverridden = entries.some(
              (entry) => entry.enableAgentBrowserAccess !== undefined,
            );
            const deviceOverridden = entries.some(
              (entry) => entry.enableAgentDeviceAccess !== undefined,
            );
            if (browserOverridden || deviceOverridden) {
              const project = Option.isSome(projectService)
                ? yield* projectService.value.getById(thread.projectId)
                : Option.none();
              if (Option.isNone(project))
                return {
                  browser: browserOverridden ? false : settings.enableAgentBrowserAccess,
                  device:
                    supportsDeviceTools &&
                    settings.enableDeviceSupport &&
                    !deviceOverridden &&
                    settings.enableAgentDeviceAccess,
                  // Project tool settings are keyed by id, so they apply without the project.
                  tools: yield* toolsOf(settings, thread),
                };
            }
            const effective = resolveProjectSettings(settings, thread.projectId).settings;
            return {
              browser: effective.enableAgentBrowserAccess,
              // With the Device hub off there is no device to reach, so no tools or instructions.
              device:
                supportsDeviceTools &&
                settings.enableDeviceSupport &&
                effective.enableAgentDeviceAccess,
              tools: yield* toolsOf(settings, thread),
            };
          }).pipe(
            Effect.catch((cause) =>
              Effect.gen(function* () {
                yield* Effect.logWarning(
                  "Could not resolve agent access; withholding browser, device and user MCP servers.",
                  { threadId, cause },
                );
                // Servers can be withheld, but skills belong to the provider: every skill still
                // known to be off stays off.
                const lastKnown = (yield* mcpSessions.read(threadId))?.tools?.disabledSkills ?? [];
                const threadOff = yield* projectionStore.getThread(threadId).pipe(
                  Effect.map((thread) =>
                    Object.entries(thread.toolOverrides?.skills ?? {}).flatMap(([name, on]) =>
                      on ? [] : [name],
                    ),
                  ),
                  Effect.orElseSucceed(() => []),
                );
                return {
                  browser: false,
                  device: false,
                  tools: agentTools(
                    [],
                    providerReadsSkillSwitches(driver)
                      ? [...lastKnown, ...threadOff, ...libraryOff]
                      : [],
                  ),
                };
              }),
            ),
          );
        },
      );
      const layerScope = yield* Effect.scope;
      // Ctrl+C, or a stop that signals the whole process group, reaches the
      // provider CLIs with the server. They report their own background work
      // stopped before shutdown captures restart continuations, so provider
      // events after the signal are dropped; restart recovery owns that state.
      const shutdownSignal = { received: false };
      const onShutdownSignal = () => {
        shutdownSignal.received = true;
      };
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          process.on("SIGINT", onShutdownSignal);
          process.on("SIGTERM", onShutdownSignal);
        }),
        () =>
          Effect.sync(() => {
            process.off("SIGINT", onShutdownSignal);
            process.off("SIGTERM", onShutdownSignal);
          }),
      );
      // Scope close and release retries outlive removal from the live session map.
      const latestOpen = new Map<string, symbol>();
      const sessions = yield* Ref.make(new Map<string, LiveSessionEntry>());
      const config = yield* Effect.serviceOption(ServerConfig.ServerConfig);
      // Restoring warm chats after a restart reads the projection and opens sessions idle.
      const sqlClient = yield* Effect.serviceOption(SqlClient.SqlClient);
      const runtimePolicies = yield* Effect.serviceOption(RuntimePolicy.RuntimePolicyV2);
      const settingsChanges = Option.isSome(serverSettings)
        ? yield* serverSettings.value.subscribeChanges
        : Stream.empty;
      const keepWarm = yield* ClaudeKeepWarm.make({
        enabled: Effect.suspend(() =>
          shutdownSignal.received || Option.isNone(serverSettings) || Option.isNone(config)
            ? Effect.succeed(false)
            : serverSettings.value.getSettings.pipe(
                Effect.map((settings) => settings.keepIdleClaudeChatsWarm),
                Effect.orElseSucceed(() => false),
              ),
        ),
        changes: settingsChanges.pipe(Stream.map((settings) => settings.keepIdleClaudeChatsWarm)),
        eligible: (threadId) =>
          Effect.gen(function* () {
            const thread = yield* projectionStore.getThreadShell(threadId);
            const parent =
              thread?.lineage.relationshipToParent === "subagent" &&
              thread.lineage.parentThreadId !== null
                ? yield* projectionStore.getThreadShell(thread.lineage.parentThreadId)
                : null;
            return ClaudeKeepWarm.claudeKeepWarmThreadSkipReason(thread, parent);
          }).pipe(Effect.orElseSucceed(() => "projection_unavailable")),
        record: (threadId, usage, atMs) =>
          Effect.gen(function* () {
            if (Option.isNone(config)) return;
            // The normal Claude usage reader consumes this separate, content-free source.
            yield* appendKeepWarmUsageRows(
              fileSystem,
              `${config.value.stateDir}/claude-keep-warm`,
              (usage.modelUsage ?? [usage]).map((part) =>
                encodeUsageRow({
                  type: "assistant",
                  timestamp: DateTime.formatIso(DateTime.makeUnsafe(atMs)),
                  sessionId: `keep-warm:${threadId}`,
                  message: {
                    id: `${threadId}:${atMs}:${part.model}`,
                    model: part.model,
                    usage: {
                      input_tokens: part.inputTokens,
                      cache_read_input_tokens: part.cacheReadTokens,
                      cache_creation_input_tokens: part.cacheWriteTokens,
                      output_tokens: part.outputTokens,
                    },
                  },
                }),
              ),
            );
          }),
      });
      // One retry per released entry, so a later release with the same id
      // cannot drop cleanup for threads only the earlier session served.
      const releaseRecordRetries = yield* FiberSet.make();
      const releases = yield* FiberSet.make<void, ProviderSessionReleaseError>();
      const nextSubscriberId = yield* Ref.make(0);
      const sessionOpen = yield* KeyedLock.make<ProviderSessionId>();
      // Orders a thread's attach against a detach unloading it on the same session.
      const threadAttachment = yield* KeyedLock.make<string>();
      const threadAttachmentKey = (input: {
        readonly providerSessionId: ProviderSessionId;
        readonly threadId: ThreadId;
      }) => `${input.providerSessionId}\u0000${input.threadId}`;
      const idleTimeoutMs = Math.max(1, options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS);
      const subagentIdleTimeoutMs = Math.min(
        idleTimeoutMs,
        Math.max(1, options.subagentIdleTimeoutMs ?? DEFAULT_SUBAGENT_IDLE_TIMEOUT_MS),
      );
      const memoryPressureCheckIntervalMs = Math.max(
        1,
        options.memoryPressureCheckIntervalMs ?? DEFAULT_MEMORY_PRESSURE_CHECK_INTERVAL_MS,
      );
      const maxIdlePinMs = Math.max(0, options.maxIdlePinMs ?? DEFAULT_MAX_IDLE_PIN_MS);
      const platform = yield* HostProcess.Platform;
      const spawner = yield* Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner);
      const readMemoryPressure =
        options.readMemoryPressure ??
        (yield* makeMemoryPressureReader({
          platform,
          fileSystem,
          spawner,
        }));
      const hasExtraLiveProcesses =
        options.hasExtraLiveProcesses ??
        ((threadId: ThreadId) =>
          agentScope.hasExtraLiveProcesses === undefined
            ? Effect.succeed(true)
            : agentScope
                .hasExtraLiveProcesses(threadId)
                .pipe(Effect.catchCause(() => Effect.succeed(true))));
      const hasLongRunningWork = (shell: OrchestrationV2ThreadShell) =>
        (shell.pendingBackgroundTasks?.length ?? 0) > 0 ||
        (shell.longRunningWork?.monitorCount ?? 0) > 0 ||
        (shell.longRunningWork?.backgroundTaskCount ?? 0) > 0 ||
        (shell.longRunningWork?.runningSubagentCount ?? 0) > 0;

      const canRefreshSessionTools = (entry: LiveSessionEntry, threadId: ThreadId) =>
        Effect.gen(function* () {
          if (!entry.supportsMultipleProviderThreads && entry.busyTurns.size > 0) return false;
          const shell = yield* projectionStore.getThreadShell(threadId);
          if (!shell || hasLongRunningWork(shell)) return false;
          const pendingForThread = entry.runtime.hasPendingBackgroundWorkForThread;
          if (
            entry.supportsMultipleProviderThreads &&
            (pendingForThread || entry.busyTurns.size > 0)
          ) {
            const { providerThreads } = yield* projectionStore.getThreadRecords(threadId, [
              "providerThreads",
            ]);
            const threads = new Map(
              providerThreads
                .filter((thread) => thread.providerSessionId === entry.runtime.providerSessionId)
                .map((thread) => [thread.id, thread]),
            );
            for (const thread of entry.chats.get(threadId)?.loaded.values() ?? [])
              threads.set(thread.id, thread);
            for (const thread of threads.values()) {
              if ([...entry.busyTurns].some((turn) => turn.startsWith(busyTurnPrefix(thread.id))))
                return false;
              if (pendingForThread && (yield* pendingForThread(thread))) return false;
            }
            if (pendingForThread && threads.size > 0) return true;
          }
          return !(yield* entry.runtime.hasPendingBackgroundWork ?? Effect.succeed(false));
        }).pipe(Effect.catchCause(() => Effect.succeed(false)));

      /** Each `holdThread` whose scope is open. */
      const threadHolds = new Set<{ readonly threadId: ThreadId }>();
      const isHeld = (threadId: ThreadId) =>
        [...threadHolds].some((hold) => hold.threadId === threadId);
      const isSessionHeld = (entry: LiveSessionEntry) =>
        [...entry.attachedThreadIds, ...entry.mcpCredentialIdByThread.keys()].some(isHeld);

      /**
       * Eligible for early release ONLY under real host memory pressure:
       * finished leaf subagents with no pending questions, monitors, background
       * tasks, or working children. Without memory pressure, every chat keeps
       * the full `idleTimeoutMs` (30 min).
       */
      const isFinishedLeafSubagent = (threadId: ThreadId): Effect.Effect<boolean> =>
        Effect.gen(function* () {
          if (isHeld(threadId)) return false;
          const shell = yield* projectionStore.getThreadShell(threadId);
          if (shell === null) {
            return false;
          }
          const isSubagent =
            shell.lineage.relationshipToParent === "subagent" ||
            ProjectionStore.isLeadManagedTask(shell);
          if (!isSubagent) {
            return false;
          }
          if (shell.pendingRuntimeRequest !== null || hasLongRunningWork(shell)) {
            return false;
          }
          const activity = yield* projectionStore.getDelegatedCompletionActivity(threadId);
          return !activity.hasWorkingSubagents;
        }).pipe(Effect.catchCause(() => Effect.succeed(false)));
      type AgentAccess = Effect.Success<ReturnType<typeof agentAccessSettings>>;
      interface PreparedMcpCredential {
        readonly fingerprint?: string;
        readonly mcpCredentialId: string | undefined;
      }
      /**
       * A session being opened for a chat, or a chat joining one. Until that is on the session's
       * record, nobody else can see its program and credential.
       */
      interface SessionSetup {
        readonly threadId: ThreadId;
        readonly instanceId: ProviderInstanceId;
        /**
         * Until the session's record holds it. Adapters like ACP and OpenCode give it to their
         * program while they start, so a racing release must not revoke it.
         */
        mcpCredentialId: string | undefined;
        /** Told to end: its chat was archived or deleted, or its account closed. */
        readonly ended: Deferred.Deferred<void>;
        /** On record, or gone with its program and credential. */
        readonly over: Deferred.Deferred<void>;
      }
      const sessionSetups = new Set<SessionSetup>();
      /**
       * A credential works for exactly as long as a session holds it: one that recorded it, or one
       * being set up with it. Whoever lets go last revokes it. The registry asks the same about one
       * that was not used for a day, should one ever be forgotten.
       */
      const isMcpCredentialHeld = (threadId: ThreadId, mcpCredentialId: string) => {
        for (const setup of sessionSetups) {
          if (setup.mcpCredentialId === mcpCredentialId) return true;
        }
        for (const entry of Ref.getUnsafe(sessions).values()) {
          if (entry.mcpCredentialIdByThread.get(threadId) === mcpCredentialId) return true;
        }
        return false;
      };
      yield* mcpSessionRegistry.askWhetherHeld(isMcpCredentialHeld);
      const revokeUnheldMcpCredential = (threadId: ThreadId, mcpCredentialId: string) =>
        Effect.suspend(() =>
          mcpConfigs.has(mcpCredentialId)
            ? clearMcpSession(threadId, mcpCredentialId, () =>
                isMcpCredentialHeld(threadId, mcpCredentialId),
              )
            : Effect.void,
        );
      /** What each credential's session was set up with, for as long as the credential works. */
      const mcpConfigs = new Map<string, McpProviderSessionConfig>();
      const setMcpSession = (config: McpProviderSessionConfig) => {
        mcpConfigs.set(config.providerSessionId, config);
        return mcpSessions.set(config);
      };
      /**
       * What runs outside a session, such as a side chat, reads one config per thread, the last one
       * set. A thread can have two live sessions, for example while it changes accounts, so that is
       * the one of the session about to run.
       */
      const useMcpSession = (threadId: ThreadId, mcpCredentialId: string) =>
        mcpSessions.read(threadId).pipe(
          Effect.flatMap((current) => {
            const config = mcpConfigs.get(mcpCredentialId);
            return config === undefined || current?.providerSessionId === mcpCredentialId
              ? Effect.void
              : mcpSessions.set(config);
          }),
        );
      /**
       * Gives what a session's program does the tools of that session. A session that is starting
       * is not on record yet, so it names its credential.
       */
      const withOwnMcpSession = (
        providerSessionId: ProviderSessionId,
        starting?: { readonly threadId: ThreadId; readonly mcpCredentialId: string | undefined },
      ) =>
        Effect.provideService(McpProviderSessions.OwnMcpProviderSession, (threadId) => {
          const mcpCredentialId =
            Ref.getUnsafe(sessions)
              .get(sessionKey(providerSessionId))
              ?.mcpCredentialIdByThread.get(threadId) ??
            (starting?.threadId === threadId ? starting.mcpCredentialId : undefined);
          return mcpCredentialId === undefined ? undefined : mcpConfigs.get(mcpCredentialId);
        });
      const dropSetupCredential = (setup: SessionSetup) =>
        Effect.suspend(() => {
          const { threadId, mcpCredentialId } = setup;
          setup.mcpCredentialId = undefined;
          return mcpCredentialId === undefined
            ? Effect.void
            : revokeUnheldMcpCredential(threadId, mcpCredentialId);
        }).pipe(Effect.uninterruptible);
      /** Runs `run`, or stops it and goes on with `ended` once `endSetups` says so. */
      const whileSetUp = <A, E, R>(
        { threadId, instanceId }: Pick<SessionSetup, "threadId" | "instanceId">,
        run: (setup: SessionSetup) => Effect.Effect<A, E, R>,
        ended: Effect.Effect<A, E>,
      ) =>
        Effect.acquireUseRelease(
          Effect.sync(() => {
            const setup: SessionSetup = {
              threadId,
              instanceId,
              mcpCredentialId: undefined,
              ended: Deferred.makeUnsafe(),
              over: Deferred.makeUnsafe(),
            };
            sessionSetups.add(setup);
            return setup;
          }),
          (setup) =>
            Effect.raceFirst(
              Effect.suspend(() => run(setup)),
              Effect.andThen(Deferred.await(setup.ended), ended),
            ),
          (setup) =>
            Effect.andThen(
              dropSetupCredential(setup),
              Effect.sync(() => {
                sessionSetups.delete(setup);
                Deferred.doneUnsafe(setup.over, Exit.void);
              }),
            ),
        );
      /** Tells them to end at once. The effect waits until they are over. */
      const endSetups = (setups: ReadonlyArray<SessionSetup>) => {
        for (const { ended } of setups) Deferred.doneUnsafe(ended, Exit.void);
        return Effect.forEach(setups, ({ over }) => Deferred.await(over), { discard: true });
      };
      const mcpPrepareLock = yield* KeyedLock.make<ThreadId>();
      /**
       * Resolves (or mints) the thread's MCP credential, which `setup` then keeps until its
       * session recorded it. Refuse a late start for an archived or deleted chat before
       * the adapter can launch a program with no tools.
       * Serialized per thread, so two concurrent prepares share one credential
       * instead of each minting its own.
       */
      const prepareMcpSession = (
        providerSessionId: ProviderSessionId,
        driver: string,
        setup: SessionSetup,
        known: {
          readonly access?: AgentAccess | undefined;
          /** The credential the session has on record, which its program can still use. */
          readonly recorded?: string | undefined;
        } = {},
      ): Effect.Effect<PreparedMcpCredential, ProviderSessionActivityError> => {
        const { threadId, instanceId: providerInstanceId } = setup;
        return options.configureMcp === false
          ? mcpSessions
              .clear(threadId)
              .pipe(Effect.as<PreparedMcpCredential>({ mcpCredentialId: undefined }))
          : mcpPrepareLock.withLock(
              threadId,
              Effect.gen(function* () {
                // Read here, as one that ends from now on ends `setup` as well.
                const thread = Option.getOrUndefined(
                  yield* Effect.option(projectionStore.getThread(threadId)),
                );
                if (thread && (thread.archivedAt !== null || thread.deletedAt !== null)) {
                  return yield* new ProviderSessionActivityError({
                    providerSessionId,
                    cause: "The chat was archived or deleted.",
                  });
                }
                // Reuse a still-valid credential for this thread instead of
                // rotating: long-lived provider processes (codex app-server)
                // build their MCP client once per conversation and keep using
                // the credential it started with, so a thread that detaches and
                // re-attaches across a workspace handoff must come back to the
                // same token or the process's tool calls fail auth.
                const {
                  browser: browserToolsAvailable,
                  device: deviceToolsAvailable,
                  tools,
                } = known.access ?? (yield* agentAccessSettings(threadId, driver, thread));
                const capabilities = new Set<
                  import("../mcp/McpInvocationContext.ts").McpCapability
                >(["orchestration", "worktree", "pull-requests"]);
                if (browserToolsAvailable) capabilities.add("preview");
                if (deviceToolsAvailable) capabilities.add("device");
                const existing =
                  (known.recorded === undefined ? undefined : mcpConfigs.get(known.recorded)) ??
                  (yield* mcpSessions.read(threadId));
                if (existing !== undefined) {
                  // Hold before the async resolve so a release cannot
                  // revoke the credential between validation and reservation.
                  setup.mcpCredentialId = existing.providerSessionId;
                  const rawToken = existing.authorizationHeader.replace(/^Bearer\s+/, "");
                  const resolved = yield* mcpSessionRegistry.resolve(rawToken);
                  if (
                    resolved !== undefined &&
                    resolved.thread.threadId === threadId &&
                    resolved.thread.providerInstanceId === providerInstanceId &&
                    // A flipped browser-access setting must not survive through
                    // credential reuse: rotate so the new scope reflects it.
                    resolved.capabilities.has("preview") === browserToolsAvailable &&
                    resolved.capabilities.has("device") === deviceToolsAvailable
                  ) {
                    // The credential stays; the user's tools are re-read on
                    // every prepare so a reopened process picks up an edit.
                    if (existing.tools?.fingerprint !== tools.fingerprint) {
                      yield* setMcpSession({ ...existing, tools });
                      if (Option.isSome(commandRelay)) {
                        yield* commandRelay.value.close(threadId, existing.providerSessionId);
                      }
                    }
                    return {
                      mcpCredentialId: existing.providerSessionId,
                      fingerprint: tools.fingerprint,
                    };
                  }
                  // Gone with this, unless another live session of the thread uses it.
                  yield* dropSetupCredential(setup);
                }
                const credential = yield* mcpSessionRegistry
                  .issue({ threadId, providerInstanceId, browserToolsAvailable, capabilities })
                  .pipe(
                    Effect.tap(({ config }) => {
                      setup.mcpCredentialId = config.providerSessionId;
                      return setMcpSession({ ...config, tools, ...commandsOnFirstUse });
                    }),
                    // Stopped in between, nobody would know of it to revoke it.
                    Effect.uninterruptible,
                  );
                return {
                  mcpCredentialId: credential.config.providerSessionId,
                  fingerprint: tools.fingerprint,
                };
              }),
            );
      };
      const commandsOnFirstUse: Pick<McpProviderSessionConfig, "relayCommands"> = Option.isNone(
        commandRelay,
      )
        ? {}
        : {
            relayCommands: (session, commandHost) =>
              projectionStore.getThread(session.threadId).pipe(
                Effect.map((thread) => thread.projectId),
                Effect.orElseSucceed(() => null),
                Effect.flatMap((projectId) =>
                  commandRelay.value.relay(session, commandHost, projectId),
                ),
              ),
          };
      /**
       * With a credential id, revocation is scoped to that credential and the
       * config slot is cleared only while it still holds it; a replacement
       * session's newer credential survives, as does one that `held` says is in
       * use. Without an id, the chat has ended and everything it has goes.
       */
      const clearMcpSession = (
        threadId: ThreadId,
        mcpCredentialId?: string,
        held?: () => boolean,
      ) =>
        Effect.gen(function* () {
          // Another session can get the slot between these steps, so only what was revoked leaves it.
          if (mcpCredentialId === undefined) {
            const ended = [...mcpConfigs].filter(([, config]) => config.threadId === threadId);
            yield* mcpSessionRegistry.revokeThread(threadId);
            for (const [id] of ended) {
              mcpConfigs.delete(id);
              yield* mcpSessions.clear(threadId, id);
            }
          } else {
            if (!(yield* mcpSessionRegistry.revokeProviderSession(mcpCredentialId, held))) return;
            mcpConfigs.delete(mcpCredentialId);
            yield* mcpSessions.clear(threadId, mcpCredentialId);
          }
          if (Option.isSome(commandRelay)) {
            yield* commandRelay.value.close(threadId, mcpCredentialId);
          }
        }).pipe(
          // Stopped in between, the rest would still show the credential as one that works.
          Effect.uninterruptible,
        );

      const publishToSubscribers = (
        entry: LiveSessionEntry,
        event: ProviderAdapter.ProviderAdapterV2Event,
      ) => {
        for (const { queue, accept } of Ref.getUnsafe(entry.eventSubscribers).values()) {
          if (accept && !accept(event)) continue;
          if (queue.state._tag !== "Open" || Queue.offerUnsafe(queue, event)) continue;
          // Preserve the FIFO prefix, then fail this subscriber explicitly.
          Queue.failCauseUnsafe(
            queue,
            Cause.fail(
              new ProviderAdapter.ProviderAdapterEventStreamError({
                raisedByT3: true,
                driver: entry.runtime.driver,
                providerSessionId: entry.runtime.providerSessionId,
                cause: PROVIDER_EVENT_QUEUE_FULL,
              }),
            ),
          );
        }
      };

      // Queued provider events may commit after the release scan. Register a second
      // pass before closing the queues, including those a consumer closes early.
      const subscriberReleaseCleanup = new WeakMap<
        ProviderSessionEventQueue,
        Effect.Effect<void>
      >();
      const closeSubscribers = (
        entry: LiveSessionEntry,
        afterDrain: Effect.Effect<void>,
        cause?: Cause.Cause<ProviderAdapter.ProviderAdapterV2Error>,
      ) =>
        Ref.modify(entry.eventSubscribers, (subscribers) => {
          const drained = [...subscribers.values()].map(({ queue }) => {
            const read = Deferred.makeUnsafe<void>();
            subscriberReleaseCleanup.set(
              queue,
              Effect.andThen(Deferred.succeed(read, undefined), afterDrain),
            );
            return read;
          });
          return [{ subscribers, drained }, new Map()] as const;
        }).pipe(
          Effect.flatMap(({ subscribers, drained }) =>
            Effect.forEach(
              subscribers.values(),
              ({ queue }) =>
                cause === undefined ? Queue.end(queue) : Queue.failCause(queue, cause),
              {
                discard: true,
              },
            ).pipe(Effect.as(Effect.forEach(drained, Deferred.await, { discard: true }))),
          ),
        );

      // Server shutdown interrupts subscribers rather than ending them: a
      // cleanly ended stream without a terminal fails its run, while an
      // interrupted one leaves run settlement to restart recovery.
      const interruptSubscribers = (entry: LiveSessionEntry) =>
        Effect.gen(function* () {
          const subscribers = yield* Ref.getAndSet(entry.eventSubscribers, new Map());
          yield* Effect.forEach(
            subscribers.values(),
            ({ queue }) =>
              Queue.clear(queue).pipe(Effect.ignore, Effect.andThen(Queue.interrupt(queue))),
            { discard: true },
          );
        });

      const cancelIdleFiber = (fiber: Fiber.Fiber<void, never> | null) =>
        fiber === null ? Effect.void : Fiber.interrupt(fiber).pipe(Effect.ignore);

      const writeProviderSessionEvents = (input: {
        readonly runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime;
        readonly threadIds: Iterable<ThreadId>;
        readonly type: "provider-session.attached" | "provider-session.updated";
        readonly payload: OrchestrationV2ProviderSession;
        readonly onlyIfLatest?: () => boolean;
      }) =>
        Effect.gen(function* () {
          const now = yield* DateTime.now;
          const events = yield* Effect.forEach(input.threadIds, (threadId) =>
            Effect.gen(function* () {
              return {
                id: yield* idAllocator.allocate.event({
                  threadId,
                  providerSessionId: input.runtime.providerSessionId,
                }),
                type: input.type,
                threadId,
                driver: input.runtime.driver,
                providerInstanceId: input.runtime.instanceId,
                occurredAt: now,
                payload: input.payload,
              } satisfies OrchestrationV2DomainEvent;
            }),
          );
          if (events.length > 0) {
            const current = input.onlyIfLatest;
            yield* eventSink.write({
              events,
              // Compare in the write transaction so a newer status cannot land in between.
              ...(current === undefined
                ? {}
                : { prepareEvents: Effect.sync(() => (current() ? events : [])) }),
            });
          }
        });

      const writeReleasedSessionEvents = (input: {
        readonly entry: LiveSessionEntry;
        readonly reason: ProviderSessionReleaseReason;
        readonly detail?: string;
      }) =>
        Effect.gen(function* () {
          const now = yield* DateTime.now;
          const payload: OrchestrationV2ProviderSession = {
            ...input.entry.runtime.providerSession,
            status: releaseStatusFor(input.reason),
            updatedAt: now,
            lastError:
              input.reason === "runtime_error"
                ? (input.detail ?? "Provider runtime failed.")
                : null,
          };
          const key = sessionKey(input.entry.runtime.providerSessionId);
          const isLatest = () => latestOpen.get(key) === input.entry.openGeneration;
          yield* writeProviderSessionEvents({
            runtime: input.entry.runtime,
            threadIds: input.entry.attachedThreadIds,
            type: "provider-session.updated",
            payload,
            onlyIfLatest: isLatest,
          });
        });

      // A detach removes its thread before releasing, but that thread's records still need releasing.
      const releasedThreadIds = (input: {
        readonly entry: LiveSessionEntry;
        readonly detachedThreadId?: ThreadId;
      }) => {
        const threadIds = new Set(input.entry.attachedThreadIds);
        if (input.detachedThreadId !== undefined) threadIds.add(input.detachedThreadId);
        return threadIds;
      };

      const writeReleasedRuntimeRequestEvents = (input: {
        readonly entry: LiveSessionEntry;
        readonly reason: ProviderSessionReleaseReason;
        /** Requests created later belong to a replacement session with the same id. */
        readonly releasedAt: DateTime.Utc;
        readonly detachedThreadId?: ThreadId;
      }) =>
        Effect.gen(function* () {
          const providerSessionId = input.entry.runtime.providerSessionId;
          const now = yield* DateTime.now;
          const status = releasedRuntimeRequestStatusFor(input.reason);
          const reason =
            input.reason === "runtime_error"
              ? "Provider session failed before this runtime request was resolved."
              : "Provider session was closed before this runtime request was resolved.";

          const events: Array<OrchestrationV2DomainEvent> = [];
          for (const threadId of releasedThreadIds(input)) {
            const projection = yield* projectionStore.getThreadRecords(
              threadId,
              ["runtimeRequests", "nodes", "turnItems"],
              {
                pendingRuntimeRequestControls: true,
                turnItemTypes: ["approval_request", "user_input_request"],
              },
            );
            const releasedRequests = projection.runtimeRequests.filter(
              (request) =>
                request.status === "pending" &&
                request.responseCapability.type === "live" &&
                request.responseCapability.providerSessionId === providerSessionId &&
                DateTime.isLessThanOrEqualTo(request.createdAt, input.releasedAt),
            );
            if (releasedRequests.length === 0) {
              continue;
            }

            for (const request of releasedRequests) {
              events.push({
                id: yield* idAllocator.allocate.event({
                  threadId,
                  providerSessionId,
                }),
                type: "runtime-request.updated",
                threadId,
                nodeId: request.nodeId,
                driver: input.entry.runtime.driver,
                occurredAt: now,
                payload: {
                  ...request,
                  status,
                  responseCapability: {
                    type: "not_resumable",
                    reason,
                  },
                  resolvedAt: now,
                },
              });

              const requestNode = projection.nodes.find((node) => node.id === request.nodeId);
              if (requestNode !== undefined) {
                events.push({
                  id: yield* idAllocator.allocate.event({
                    threadId,
                    providerSessionId,
                  }),
                  type: "node.updated",
                  threadId,
                  ...(requestNode.runId === null ? {} : { runId: requestNode.runId }),
                  nodeId: requestNode.id,
                  driver: input.entry.runtime.driver,
                  occurredAt: now,
                  payload: {
                    ...requestNode,
                    status: input.reason === "runtime_error" ? "failed" : "cancelled",
                    completedAt: now,
                  },
                });
              }

              const turnItem = projection.turnItems.find(
                (item) =>
                  (item.type === "approval_request" || item.type === "user_input_request") &&
                  item.requestId === request.id,
              );
              if (turnItem !== undefined) {
                events.push({
                  id: yield* idAllocator.allocate.event({
                    threadId,
                    providerSessionId,
                  }),
                  type: "turn-item.updated",
                  threadId,
                  ...(turnItem.runId === null ? {} : { runId: turnItem.runId }),
                  ...(turnItem.nodeId === null ? {} : { nodeId: turnItem.nodeId }),
                  driver: input.entry.runtime.driver,
                  occurredAt: now,
                  payload: {
                    ...turnItem,
                    status: input.reason === "runtime_error" ? "failed" : "cancelled",
                    completedAt: now,
                    updatedAt: now,
                  },
                });
              }
            }
          }

          if (events.length > 0) {
            yield* eventSink.write({ events });
          }
        });

      // Take the snapshot before a replacement can report its own tasks. Shutdown
      // leaves the roster for restart recovery. Shared servers (OpenCode) outlive
      // a session, so only process-bound runtimes opt in.
      const readReleasedProviderThreads = Effect.fn(
        "ProviderSessionManager.readReleasedProviderThreads",
      )(
        function* (input: {
          readonly entry: LiveSessionEntry;
          readonly reason: ProviderSessionReleaseReason;
          readonly detachedThreadId?: ThreadId;
          readonly rosterSequence: Effect.Effect<number | undefined, EventSink.EventSinkV2Error>;
          readonly recoveryCutoff?: DateTime.Utc;
        }) {
          if (
            input.reason === "server_shutdown" ||
            input.entry.runtime.backgroundTasksEndWithProcess !== true
          ) {
            return [];
          }
          const providerSessionId = input.entry.runtime.providerSessionId;
          const reportLoss = input.reason === "runtime_error";
          const rosterSequence = yield* input.rosterSequence;
          const released = [];
          for (const threadId of releasedThreadIds(input)) {
            const projection = yield* projectionStore.getThreadRecords(threadId, [
              "providerThreads",
            ]);
            const owned = projection.providerThreads.filter(
              (thread) => thread.providerSessionId === providerSessionId,
            );
            // An event consumer may settle these rows as soon as its stream fails.
            const open =
              reportLoss && owned.length > 0
                ? (yield* projectionStore.getThreadRecords(threadId, ["turnItems"], {
                    turnItemTypes: releasedWorkItemTypes,
                    turnItemStatuses: activeTurnItemStatuses,
                  })).turnItems
                : [];
            // A replacement may finish a turn while we drain the old process. Capture
            // the owner with the work, before a new session can start.
            const hasRoster = owned.some((thread) => thread.pendingBackgroundTasks?.length);
            const runs =
              reportLoss && (hasRoster || open.length > 0)
                ? (yield* projectionStore.getThreadRecords(threadId, ["runs"])).runs
                : [];
            // The clock can move back on either side of a crash. Trust the saved sequence
            // when we have one, even if the original turn appears to start in the future.
            const cutoff = input.recoveryCutoff;
            const later = new Set<RunId>();
            const reported = new Set<ProviderThreadId>();
            if (cutoff !== undefined && rosterSequence !== undefined && runs.length) {
              const changes = yield* eventSink
                .stream({
                  threadId,
                  afterSequence: rosterSequence,
                  throughSequence: yield* eventSink.latestSequence({ threadId }),
                  eventTypes: ["run.created", "run.updated", "provider-thread.updated"],
                })
                .pipe(Stream.runCollect);
              for (const { event } of changes) {
                if (event.type === "provider-thread.updated") reported.add(event.payload.id);
                // A replacement can also start a turn that was queued before the crash.
                if (
                  event.type === "run.created" ||
                  (event.type === "run.updated" &&
                    event.payload.status === "starting" &&
                    event.payload.startedAt === null)
                )
                  later.add(event.payload.id);
              }
            }
            const atRelease =
              cutoff === undefined
                ? runs
                : runs.filter((run) =>
                    rosterSequence !== undefined
                      ? !later.has(run.id)
                      : DateTime.isLessThanOrEqualTo(run.startedAt ?? run.requestedAt, cutoff),
                  );
            const nativeIds = new Map(
              owned.map((thread) => [thread.id, thread.nativeThreadRef?.nativeId]),
            );
            for (const providerThread of owned) {
              const noteLoss = reportLoss && providerThread.ownerNodeId === null;
              const rosterPredatesCutoff =
                cutoff === undefined ||
                (rosterSequence !== undefined
                  ? !reported.has(providerThread.id) ||
                    latestOpen.get(sessionKey(providerSessionId)) === input.entry.openGeneration
                  : DateTime.isLessThanOrEqualTo(providerThread.updatedAt, cutoff));
              released.push({
                laterRunIds: later,
                lostRunId: noteLoss
                  ? (latestStartedRun(atRelease, providerThread.id)?.id ?? null)
                  : null,
                lostTasks:
                  noteLoss && rosterPredatesCutoff
                    ? (providerThread.pendingBackgroundTasks ?? [])
                    : [],
                lostItems: noteLoss
                  ? open.flatMap((item) => {
                      if (
                        item.providerThreadId == null ||
                        !nativeIds.has(item.providerThreadId) ||
                        (item.runId !== null && later.has(item.runId)) ||
                        (item.type === "subagent" && item.origin !== "provider_native") ||
                        (input.recoveryCutoff !== undefined &&
                          DateTime.isGreaterThan(
                            item.startedAt ?? item.updatedAt,
                            input.recoveryCutoff,
                          )) ||
                        awaitingProviderThreadId(item, runs) !== providerThread.id
                      )
                        return [];
                      const resumeId =
                        item.providerThreadId === providerThread.id
                          ? undefined
                          : (nativeIds.get(item.providerThreadId) ?? undefined);
                      return [{ id: item.id, resumeId }];
                    })
                  : [],
                threadId,
                providerSessionId,
                openGeneration: input.entry.openGeneration,
                providerThreadId: providerThread.id,
                driver: providerThread.driver,
                providerInstanceId: providerThread.providerInstanceId,
                rosterSequence,
                taskIds: new Set(
                  (providerThread.pendingBackgroundTasks ?? []).map((task) => task.taskId),
                ),
              });
            }
          }
          return released;
        },
        (effect, input) =>
          effect.pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("orchestration-v2.provider-session-release-roster-read-failed", {
                providerSessionId: input.entry.runtime.providerSessionId,
                cause,
              }).pipe(Effect.as([])),
            ),
          ),
      );
      type ReleasedProviderThread = Effect.Success<
        ReturnType<typeof readReleasedProviderThreads>
      >[number];

      // Dead processes cannot report task endings; stale rosters keep threads Waiting.
      const writeReleasedRosterEvents = Effect.fn(
        "ProviderSessionManager.writeReleasedRosterEvents",
      )(function* ({
        threadId,
        providerSessionId,
        openGeneration,
        providerThreadId,
        rosterSequence,
        taskIds,
      }: ReleasedProviderThread) {
        if (taskIds.size === 0 || rosterSequence === undefined) return;
        const replaced = () => latestOpen.get(sessionKey(providerSessionId)) !== openGeneration;
        for (let attempt = 0; attempt < 3; attempt++) {
          const projection = yield* projectionStore.getThreadRecords(threadId, ["providerThreads"]);
          const providerThread = projection.providerThreads.find(
            (candidate) => candidate.id === providerThreadId,
          );
          // The write below checks the sequence again if another session opened.
          if (providerThread?.providerSessionId !== providerSessionId) return;
          const tasks = providerThread.pendingBackgroundTasks ?? [];
          const remaining = tasks.filter((task) => !taskIds.has(task.taskId));
          if (remaining.length === tasks.length) return;
          const now = yield* DateTime.now;
          const { committed } = yield* eventSink.writeIfProviderThreadUnchanged({
            expected: providerThread,
            unchangedSince: () => (replaced() ? { threadId, sequence: rosterSequence } : undefined),
            events: [
              {
                id: yield* idAllocator.allocate.event({ threadId, providerSessionId }),
                type: "provider-thread.updated",
                threadId,
                driver: providerThread.driver,
                providerInstanceId: providerThread.providerInstanceId,
                occurredAt: now,
                payload: {
                  ...providerThread,
                  pendingBackgroundTasks: remaining,
                  updatedAt: now,
                },
              },
            ],
          });
          if (committed || replaced()) return;
        }
        yield* Effect.logWarning("orchestration-v2.provider-session-release-roster-conflict", {
          providerSessionId,
          providerThreadId,
        });
      });

      // Tool calls the dead process started never report an end either, and run finalization
      // keeps them open for a late result. Items started after the release belong to a
      // replacement session.
      const writeReleasedToolCallEvents = Effect.fn(
        "ProviderSessionManager.writeReleasedToolCallEvents",
      )(function* (released: ReleasedProviderThread, releasedAt: DateTime.Utc) {
        const { threadId, providerSessionId, providerThreadId, driver } = released;
        const readCutOff = projectionStore
          .getThreadRecords(threadId, ["turnItems"], {
            turnItemTypes: releasedWorkItemTypes,
            turnItemStatuses: activeTurnItemStatuses,
          })
          .pipe(
            Effect.map((projection) =>
              projection.turnItems.filter(
                (item) =>
                  item.type !== "subagent" &&
                  item.providerThreadId === providerThreadId &&
                  DateTime.isLessThanOrEqualTo(item.startedAt ?? item.updatedAt, releasedAt),
              ),
            ),
          );
        // One write per item: a late completion from the dead session's queued events rejects
        // only the interrupt of its own item, and that item then is no longer open. Read again
        // after each pass: queued events can also store more cut-off items.
        let pending = yield* readCutOff;
        for (let pass = 0; pass < 3 && pending.length > 0; pass++) {
          const { nodes } = yield* projectionStore.getThreadRecords(threadId, ["nodes"], {
            nodeIds: pending.flatMap((item) => (item.nodeId === null ? [] : [item.nodeId])),
          });
          for (const item of pending) {
            const now = yield* DateTime.now;
            const node = nodes.find((candidate) => candidate.id === item.nodeId);
            const events: Array<OrchestrationV2DomainEvent> = [];
            if (node !== undefined && isOrchestrationV2WorkActive(node.status)) {
              events.push({
                id: yield* idAllocator.allocate.event({ threadId, providerSessionId }),
                type: "node.updated",
                threadId,
                ...(node.runId === null ? {} : { runId: node.runId }),
                nodeId: node.id,
                driver,
                occurredAt: now,
                payload: { ...node, status: "interrupted", completedAt: now },
              });
            }
            events.push({
              id: yield* idAllocator.allocate.event({ threadId, providerSessionId }),
              type: "turn-item.updated",
              threadId,
              ...(item.runId === null ? {} : { runId: item.runId }),
              ...(item.nodeId === null ? {} : { nodeId: item.nodeId }),
              driver,
              occurredAt: now,
              payload: { ...item, status: "interrupted", completedAt: now, updatedAt: now },
            });
            yield* eventSink.writeIfTurnItemUnchanged({ expected: item, events });
          }
          pending = yield* readCutOff;
        }
        if (pending.length === 0) return;
        yield* Effect.logWarning("orchestration-v2.provider-session-release-tool-call-conflict", {
          providerSessionId,
          providerThreadId,
          openToolCalls: pending.length,
        });
      });

      // Background native subagents die with the process too, often after their run completed,
      // so run finalization does not end them. One started or resumed after the release belongs
      // to a replacement session.
      const writeReleasedSubagentEvents = Effect.fn(
        "ProviderSessionManager.writeReleasedSubagentEvents",
      )(function* (
        released: Pick<
          ReleasedProviderThread,
          "threadId" | "providerSessionId" | "providerThreadId" | "providerInstanceId" | "driver"
        >,
        releasedAt: DateTime.Utc,
        ended?: {
          readonly subagentId: OrchestrationV2Subagent["id"];
          readonly outcome: ProviderAdapter.ProviderAdapterV2SubagentOutcome;
        },
      ) {
        const { threadId, providerSessionId, providerThreadId, driver } = released;
        const readCutOff = Effect.gen(function* () {
          const { subagents, turnItems } = yield* projectionStore.getThreadRecords(
            threadId,
            ["subagents", "turnItems"],
            {
              activeSubagentsOnly: true,
              turnItemTypes: releasedWorkItemTypes,
              turnItemStatuses: activeTurnItemStatuses,
            },
          );
          const cutOff = subagents.filter((subagent) => {
            if (
              (ended !== undefined && subagent.id !== ended.subagentId) ||
              subagent.origin !== "provider_native" ||
              subagent.driver !== driver ||
              subagent.providerInstanceId !== released.providerInstanceId ||
              !isOrchestrationV2WorkActive(subagent.status) ||
              DateTime.isGreaterThan(subagent.startedAt ?? subagent.updatedAt, releasedAt)
            ) {
              return false;
            }
            // A missing item leaves only the native record, which can lack a thread id on Claude.
            const item = turnItems.find(
              (candidate) => candidate.type === "subagent" && candidate.subagentId === subagent.id,
            );
            return item !== undefined
              ? item.providerThreadId === providerThreadId
              : subagent.providerThreadId === null ||
                  subagent.providerThreadId === providerThreadId;
          });
          return { subagents: cutOff, turnItems };
        });
        let pending = yield* readCutOff;
        for (let pass = 0; pass < 3 && pending.subagents.length > 0; pass++) {
          const { nodes } = yield* projectionStore.getThreadRecords(threadId, ["nodes"], {
            nodeIds: pending.subagents.map((subagent) => subagent.id),
          });
          const projection = { ...pending, nodes };
          for (const subagent of pending.subagents) {
            const now = yield* DateTime.now;
            const allocateEventId = () =>
              idAllocator.allocate.event({ threadId, providerSessionId });
            const events = yield* endOrphanedNativeSubagent({
              projection,
              subagentId: subagent.id,
              status: "interrupted",
              ...ended?.outcome,
              now,
              emitted: [],
              allocateEventId,
            });
            if (subagent.childThreadId !== null) {
              const child = yield* projectionStore
                .getThreadRecords(subagent.childThreadId, ["nodes", "providerTurns", "turnItems"], {
                  turnItemRunIds: [null],
                  turnItemStatuses: activeTurnItemStatuses,
                })
                .pipe(
                  Effect.catchTags({
                    ProjectionStoreThreadNotFoundError: () => Effect.succeed(null),
                  }),
                );
              if (child !== null) {
                events.push(
                  ...(yield* endRunlessRootTurns({
                    threadId: subagent.childThreadId,
                    providerInstanceId: subagent.providerInstanceId,
                    // A root started later belongs to the subagent's next run.
                    projection:
                      ended === undefined
                        ? child
                        : {
                            ...child,
                            nodes: child.nodes.filter(
                              ({ startedAt }) =>
                                startedAt === null ||
                                DateTime.isLessThanOrEqualTo(startedAt, ended.outcome.completedAt),
                            ),
                          },
                    status: ended?.outcome.status ?? "interrupted",
                    ...(ended === undefined ? {} : { completedAt: ended.outcome.completedAt }),
                    now,
                    emitted: events,
                    allocateEventId,
                  })),
                );
              }
            }
            // A late update from the dead session's queued events or a resume rejects only this write.
            yield* eventSink.writeIfSubagentUnchanged({ expected: subagent, events });
          }
          pending = yield* readCutOff;
        }
        if (pending.subagents.length === 0) return;
        yield* Effect.logWarning("orchestration-v2.provider-session-release-subagent-conflict", {
          providerSessionId,
          providerThreadId,
          openSubagents: pending.subagents.length,
        });
      });

      // A subagent can outlive the session that watched it. Its end is asked for once its thread
      // is loaded again.
      const settleLeftoverSubagents = Effect.fn("ProviderSessionManager.settleLeftoverSubagents")(
        function* (
          runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime,
          threadId: ThreadId,
          providerThread: OrchestrationV2ProviderThread,
          loadedAt: DateTime.Utc,
        ) {
          const { subagentOutcome, driver, providerSessionId, instanceId } = runtime;
          if (subagentOutcome === undefined) return;
          const { subagents } = yield* projectionStore.getThreadRecords(threadId, ["subagents"], {
            activeSubagentsOnly: true,
          });
          const settle = Effect.fnUntraced(function* (subagent: OrchestrationV2Subagent) {
            const { childThreadId, startedAt } = subagent;
            if (
              subagent.origin !== "provider_native" ||
              subagent.providerInstanceId !== instanceId ||
              childThreadId === null ||
              startedAt === null ||
              DateTime.isGreaterThan(startedAt, loadedAt)
            )
              return;
            const child = (yield* projectionStore.getThreadRecords(childThreadId, [
              "providerThreads",
            ])).providerThreads.find((thread) => thread.id === subagent.providerThreadId);
            const nativeThreadId = child?.nativeThreadRef?.nativeId;
            if (nativeThreadId == null) return;
            const outcome = yield* subagentOutcome({
              providerThread,
              subagentId: subagent.id,
              nativeThreadId,
              startedAt,
            });
            if (outcome === undefined) return;
            yield* writeReleasedSubagentEvents(
              {
                threadId,
                providerSessionId,
                providerThreadId: providerThread.id,
                providerInstanceId: instanceId,
                driver,
              },
              loadedAt,
              { subagentId: subagent.id, outcome },
            );
          });
          yield* Effect.forEach(
            subagents,
            (subagent) =>
              settle(subagent).pipe(
                Effect.catchCause((cause) =>
                  Effect.logWarning("orchestration-v2.leftover-subagent-settle-failed", {
                    threadId,
                    subagentId: subagent.id,
                    cause,
                  }),
                ),
              ),
            { concurrency: "unbounded", discard: true },
          );
        },
      );

      // Reuse the restart continuation and its Stop, account and newer-turn checks.
      // A quiet dev server gets a note on the next prompt without waking an idle chat.
      const writeReleasedWorkNote = Effect.fn("ProviderSessionManager.writeReleasedWorkNote")(
        function* (
          input: Pick<
            ReleasedProviderThread,
            | "threadId"
            | "providerSessionId"
            | "providerThreadId"
            | "driver"
            | "lostTasks"
            | "lostItems"
          > & {
            readonly lostRunId?: RunId | null;
            readonly laterRunIds?: ReadonlySet<RunId>;
          },
        ) {
          const { threadId, providerSessionId, providerThreadId, driver, lostTasks, lostItems } =
            input;
          if (lostTasks.length === 0 && lostItems.length === 0) return;
          const resumeIds = new Map(lostItems.map(({ id, resumeId }) => [id, resumeId]));
          const { runs, turnItems } = yield* projectionStore.getThreadRecords(
            threadId,
            ["runs", "turnItems"],
            {
              turnItemIds: [...resumeIds.keys()],
              turnItemStatuses: ["interrupted", "failed"],
            },
          );
          const latest = latestStartedRun(runs, providerThreadId);
          // The live background_work.lost event has no release snapshot.
          const run =
            input.lostRunId === undefined
              ? latest
              : runs.find((candidate) => candidate.id === input.lostRunId);
          if (run == null || run.status === "rolled_back") return;
          // Completions queued ahead of the exit win. A roster and a tool row
          // can refer to the same native command.
          const nativeChildren = new Set(
            turnItems.flatMap((item) =>
              item.type === "subagent"
                ? [item.nativeItemRef?.nativeId, resumeIds.get(item.id)]
                : [],
            ),
          );
          const roster = lostTasks.filter(
            (task) => task.parentTaskId === undefined || !nativeChildren.has(task.parentTaskId),
          );
          const taskIds = new Set(roster.map((task) => task.taskId));
          const lost = [
            ...roster.map((task) => withDriverShellWake(cancelledRosterTaskWork(task), driver)),
            ...turnItems.flatMap((item) => {
              if (item.nativeItemRef?.nativeId && taskIds.has(item.nativeItemRef.nativeId))
                return [];
              const work = cancelledTurnItemWork(item, resumeIds.get(item.id));
              return work === undefined ? [] : [withDriverShellWake(work, driver)];
            }),
          ];
          if (lost.length === 0) return;
          const existing = run.restartCancelledBackgroundWork ?? [];
          const merged = mergeRestartCancelledBackgroundWork(
            existing,
            lost.map((work) => ({ ...work, providerExited: true })),
          );
          if (merged.length === existing.length) return;
          // The replacement can also look older by completion time.
          const later = input.laterRunIds;
          const newerTurn = later?.size
            ? latestStartedRun(
                runs.filter((candidate) => later.has(candidate.id)),
                providerThreadId,
              )
            : null;
          const wake =
            latest?.id === run.id &&
            !newerTurn &&
            (run.status === "completed" || run.status === "waiting") &&
            lost.some(isAwaitedWork);
          yield* eventSink.writeWithEffects({
            events: [
              {
                id: yield* idAllocator.allocate.event({ threadId, providerSessionId }),
                type: "run.background-work-cancelled",
                threadId,
                runId: run.id,
                providerInstanceId: run.providerInstanceId,
                occurredAt: yield* DateTime.now,
                payload: {
                  runId: run.id,
                  restartCancelledBackgroundWork: merged,
                },
              },
            ],
            effects: wake
              ? [
                  {
                    id: `effect:restart-continuation:${run.id}`,
                    commandId: CommandId.make(`command:provider-exit-continuation:${run.id}`),
                    threadId,
                    request: { type: "provider-runtime.continue", sourceRunId: run.id },
                  },
                ]
              : [],
          });
        },
      );

      const settleReleasedWork = (thread: ReleasedProviderThread, releasedAt: DateTime.Utc) =>
        writeReleasedToolCallEvents(thread, releasedAt).pipe(
          Effect.andThen(writeReleasedSubagentEvents(thread, releasedAt)),
        );

      const writeReleasedBackgroundWorkEvents = (
        released: ReadonlyArray<ReleasedProviderThread>,
        releasedAt: DateTime.Utc,
      ) =>
        Effect.forEach(
          released,
          (providerThread) =>
            writeReleasedRosterEvents(providerThread).pipe(
              Effect.andThen(settleReleasedWork(providerThread, releasedAt)),
            ),
          { discard: true },
        ).pipe(
          // A native child can settle on a different thread from the one awaiting it.
          Effect.andThen(Effect.forEach(released, writeReleasedWorkNote, { discard: true })),
        );

      // Records a released session as stopped and resolves the live runtime
      // requests and background-task rosters it left. Each write runs even if
      // another fails. Once a replacement session opens with the same id, it
      // owns the session status, so only the requests are settled.
      const writeReleaseRecords = (input: {
        readonly entry: LiveSessionEntry;
        readonly reason: ProviderSessionReleaseReason;
        readonly detail?: string;
        readonly releasedProviderThreads: ReadonlyArray<ReleasedProviderThread>;
        readonly releasedAt: DateTime.Utc;
        readonly detachedThreadId?: ThreadId;
        readonly onComplete?: Effect.Effect<void>;
      }) =>
        Effect.all(
          [
            Effect.exit(writeReleasedSessionEvents(input)),
            Effect.exit(
              writeReleasedRuntimeRequestEvents(input).pipe(
                input.entry.requestEventPermit.withPermits(1),
              ),
            ),
            Effect.exit(
              writeReleasedBackgroundWorkEvents(input.releasedProviderThreads, input.releasedAt),
            ),
          ],
          { concurrency: 1 },
        ).pipe(
          Effect.flatMap(Exit.asVoidAll),
          Effect.tap(
            () =>
              input.onComplete ??
              Effect.sync(() => {
                // The generation guards both the session status and the roster, including retries.
                const key = sessionKey(input.entry.runtime.providerSessionId);
                if (latestOpen.get(key) === input.entry.openGeneration) latestOpen.delete(key);
              }),
          ),
        );

      // The session already left the live map, so a later release finds
      // nothing to do. Without a retry the UI would keep a ready session and
      // answerable approvals until a server restart. Each attempt holds the
      // session's open lock, so it sees a replacement that opened meanwhile.
      const retryReleaseRecords = (input: Parameters<typeof writeReleaseRecords>[0]) => {
        const providerSessionId = input.entry.runtime.providerSessionId;
        const attempt = Effect.gen(function* () {
          const exit = yield* Effect.exit(
            sessionOpen.withLock(providerSessionId, writeReleaseRecords(input)),
          );
          if (Exit.isSuccess(exit) || Cause.hasInterruptsOnly(exit.cause)) return yield* exit;
          yield* Effect.logWarning("orchestration-v2.provider-session-release-records-failed", {
            providerSessionId,
            cause: exit.cause,
          });
          // A failed SQL commit is a defect, so every failure but interruption
          // is retried.
          return yield* Effect.fail(exit.cause);
        });
        return attempt.pipe(
          Effect.retry({
            schedule: Schedule.exponential("1 second").pipe(
              Schedule.modifyDelay(({ duration }) =>
                Effect.succeed(Duration.min(duration, Duration.seconds(30))),
              ),
            ),
          }),
          Effect.delay("1 second"),
          FiberSet.run(releaseRecordRetries),
        );
      };

      const logReleaseFailure =
        (providerSessionId: ProviderSessionId) =>
        <E, R>(release: Effect.Effect<void, E, R>) =>
          release.pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("orchestration-v2.provider-session-release-failed", {
                providerSessionId,
                cause,
              }),
            ),
          );

      /**
       * The release of each session that left the live map, until it saved everything and the
       * program is gone, which can be after the release gave up on it.
       */
      const releasing = new Map<
        LiveSessionEntry,
        {
          fiber: Fiber.Fiber<void, ProviderSessionReleaseError>;
          roster: Deferred.Deferred<ReadonlyArray<ReleasedProviderThread> | null>;
        }
      >();
      // Seal the snapshot on timeout, even if the original read cannot be interrupted.
      // null means cleanup needs a fresh read with a cutoff. An empty array is definitive.
      const awaitRoster = (
        roster: Deferred.Deferred<ReadonlyArray<ReleasedProviderThread> | null>,
      ) =>
        Deferred.isDoneUnsafe(roster)
          ? Deferred.await(roster)
          : Deferred.await(roster).pipe(
              Effect.timeoutOrElse({
                duration: "10 seconds",
                orElse: () =>
                  Deferred.succeed(roster, null).pipe(Effect.andThen(Deferred.await(roster))),
              }),
            );
      // Removes the live entry and reads the request cleanup cutoff while
      // holding the entry's request permit. A request the event pump is
      // persisting for this runtime lands before the cutoff, and once the
      // entry is gone the pump persists no more for it. A replacement's
      // requests come after its own open.
      const removeLiveEntry = (input: {
        readonly providerSessionId: ProviderSessionId;
        readonly onlyIfIdleGeneration?: number;
        readonly unlessHeld?: boolean;
        readonly silentJobs?: SilentJobs;
        readonly onlyProviderThreadIds?: ReadonlySet<ProviderThreadId>;
      }): Effect.Effect<
        readonly [Option.Option<LiveSessionEntry>, DateTime.Utc],
        ProviderSessionReleaseError
      > =>
        Effect.gen(function* () {
          const key = sessionKey(input.providerSessionId);
          const candidate = (yield* Ref.get(sessions)).get(key);
          if (candidate === undefined) {
            return [Option.none<LiveSessionEntry>(), yield* DateTime.now] as const;
          }
          const removed = yield* Effect.zip(
            Ref.modify(sessions, (current) => {
              const existing = current.get(key);
              if (existing !== candidate) {
                return [existing === undefined ? "gone" : "changed", current] as const;
              }
              if (
                input.onlyIfIdleGeneration !== undefined &&
                (existing.busyTurns.size > 0 ||
                  existing.idleGeneration !== input.onlyIfIdleGeneration ||
                  (input.unlessHeld && isSessionHeld(existing)) ||
                  (input.silentJobs !== undefined &&
                    (existing.openGeneration !== input.silentJobs.openGeneration ||
                      existing.lastProviderActivityAtMs !==
                        input.silentJobs.lastProviderActivityAtMs)))
              ) {
                return ["kept", current] as const;
              }
              if (
                input.onlyProviderThreadIds !== undefined &&
                [...existing.busyTurns].some(
                  (turn) =>
                    ![...input.onlyProviderThreadIds!].some((id) =>
                      turn.startsWith(busyTurnPrefix(id)),
                    ),
                )
              ) {
                return ["busy", current] as const;
              }
              const updated = new Map(current);
              updated.delete(key);
              releasing.set(candidate, {
                fiber: Fiber.getCurrent()!,
                roster: Deferred.makeUnsafe(),
              });
              return ["removed", updated] as const;
            }),
            DateTime.now,
          ).pipe(candidate.requestEventPermit.withPermits(1));
          const [outcome, releasedAt] = removed;
          // Another entry took this id while the permit was held; release it instead.
          if (outcome === "changed") return yield* removeLiveEntry(input);
          if (outcome === "busy")
            return yield* new ProviderSessionReleaseError({
              providerSessionId: input.providerSessionId,
              reason: "manual_shutdown",
            });
          return [
            outcome === "removed" ? Option.some(candidate) : Option.none<LiveSessionEntry>(),
            releasedAt,
          ] as const;
        });

      // Scope close can wedge on a misbehaving adapter finalizer (e.g. a
      // provider process that never yields its message stream). Time-box it so
      // the caller, and any lock or worker it holds, moves on and leaves a
      // diagnosable trail. A close that finishes late is still logged.
      const scopeClosures = new WeakMap<Scope.Closeable, Fiber.Fiber<Exit.Exit<void, never>>>();
      const scopeCloseStart = yield* KeyedLock.make<Scope.Closeable>();
      /** Joins a close that began before. */
      const startScopeClose = (scope: Scope.Closeable) =>
        scopeCloseStart.withLock(
          scope,
          Effect.gen(function* () {
            const existing = scopeClosures.get(scope);
            if (existing !== undefined) return existing;
            const closing = yield* Scope.close(scope, Exit.void).pipe(
              Effect.exit,
              Effect.forkDetach({ startImmediately: true }),
            );
            scopeClosures.set(scope, closing);
            return closing;
          }),
        );
      const closeScopeWithin = (
        scope: Scope.Closeable,
        annotations: { readonly providerSessionId?: ProviderSessionId; readonly reason: string },
        timeoutMs = RELEASE_SCOPE_CLOSE_TIMEOUT_MS,
      ) =>
        Effect.gen(function* () {
          const closeFiber = yield* startScopeClose(scope);
          const closeExit = yield* Fiber.join(closeFiber).pipe(Effect.timeoutOption(timeoutMs));
          if (Option.isNone(closeExit)) {
            yield* Effect.logWarning("orchestration-v2.provider-session-scope-close-timeout", {
              ...annotations,
              timeoutMs,
            });
            yield* Fiber.join(closeFiber).pipe(
              Effect.flatMap((exit) =>
                Exit.isFailure(exit)
                  ? Effect.logWarning("orchestration-v2.provider-session-scope-close-failed", {
                      ...annotations,
                      cause: exit.cause,
                    })
                  : Effect.logInfo(
                      "orchestration-v2.provider-session-scope-close-completed-late",
                      annotations,
                    ),
              ),
              Effect.forkDetach,
            );
          }
          return closeExit;
        });

      const handOverPrograms = Effect.fnUntraced(function* (
        entry: LiveSessionEntry,
        threadId = [...entry.attachedThreadIds][0],
      ) {
        const unit = yield* entry.runtime.scopeUnit ?? Effect.succeed(undefined);
        if (!unit || !threadId || !agentScope.handOver) return;
        const { turnBeganAt, runtime } = entry;
        yield* agentScope.handOver({ unit, threadId, instanceId: runtime.instanceId, turnBeganAt });
      });

      /** Of all its threads, also those that detached without attaching again. */
      const revokeMcpCredentials = (entry: LiveSessionEntry) =>
        Effect.forEach(
          entry.mcpCredentialIdByThread,
          ([threadId, mcpCredentialId]) => revokeUnheldMcpCredential(threadId, mcpCredentialId),
          { discard: true },
        );

      const startRelease = (input: {
        readonly providerSessionId: ProviderSessionId;
        readonly reason: ProviderSessionReleaseReason;
        readonly detail?: string;
        /** The thread whose detach released the session; it is no longer attached. */
        readonly detachedThreadId?: ThreadId;
        readonly cancelIdleFiber?: boolean;
        readonly onlyIfIdleGeneration?: number;
        /** With `onlyIfIdleGeneration`: not while a side chat uses it either. */
        readonly unlessHeld?: boolean;
        readonly silentJobs?: SilentJobs;
        readonly gracefulSubscribers?: boolean;
        readonly eventStreamCause?: Cause.Cause<ProviderAdapter.ProviderAdapterV2Error>;
        readonly confirmed?: boolean;
        readonly onlyProviderThreadIds?: ReadonlySet<ProviderThreadId>;
      }) =>
        Effect.gen(function* () {
          let recordCleanupHandedOff = false;
          return yield* Effect.acquireUseRelease(
            removeLiveEntry(input),
            ([entry, releasedAt]) =>
              Option.match(entry, {
                onNone: () => Effect.void,
                onSome: (entry) =>
                  Effect.gen(function* () {
                    let pendingGenerationUsers = 1;
                    const releaseLatestOpen = Effect.sync(() => {
                      if (--pendingGenerationUsers === 0) {
                        const key = sessionKey(entry.runtime.providerSessionId);
                        if (latestOpen.get(key) === entry.openGeneration) latestOpen.delete(key);
                      }
                    });
                    if (input.silentJobs) {
                      yield* Effect.logWarning(
                        "orchestration-v2.driver-session.silent-jobs-released",
                        {
                          providerSessionId: input.providerSessionId,
                          jobCount: input.silentJobs.jobCount,
                          oldestJobAgeMs: input.silentJobs.oldestJobAgeMs,
                        },
                      );
                    }
                    const detachedThread =
                      input.detachedThreadId === undefined
                        ? {}
                        : { detachedThreadId: input.detachedThreadId };
                    // Start the roster snapshot before subscribers settle their work. A slow
                    // read must not keep the program alive or hold up account sign-out.
                    const { roster } = releasing.get(entry)!;
                    // A timed-out read is retried after a replacement may have reported its own
                    // tasks. Keep the original boundary even if the clock moved backwards. A
                    // sequence first obtained after timeout cannot safely identify the old tasks.
                    const rosterSequence = yield* Effect.cached(
                      eventSink
                        .latestSequence()
                        .pipe(
                          Effect.map((sequence) =>
                            Deferred.isDoneUnsafe(roster) ? undefined : sequence,
                          ),
                        ),
                    );
                    const release = {
                      entry,
                      reason: input.reason,
                      rosterSequence,
                      ...detachedThread,
                    };
                    const read = yield* readReleasedProviderThreads(release).pipe(
                      Deferred.into(roster),
                      Effect.forkIn(layerScope, { startImmediately: true }),
                    );
                    // Before anything is stopped, so a Stop finds them. A replacement waits for the
                    // read above, not for this. The chat hears that `silentJobs` stopped: they do.
                    const idle = input.reason === "idle_timeout" && !input.silentJobs;
                    if ((idle || input.detail === SELECTION_CHANGED) && entry.busyTurns.size === 0)
                      yield* handOverPrograms(entry, input.detachedThreadId);
                    // On a crash the snapshot also needs the open items subscribers will close.
                    if (input.reason === "runtime_error") yield* awaitRoster(roster);
                    // A timeout frees the replacement to start. Only the cleanup passes wait
                    // for a fresh read, and only work predating the release may be settled.
                    const snapshot = yield* Effect.cached(
                      Effect.gen(function* () {
                        const threads = yield* awaitRoster(roster);
                        if (threads !== null) return threads;
                        yield* Fiber.interrupt(read).pipe(Effect.forkIn(layerScope));
                        yield* Effect.logWarning(
                          "orchestration-v2.provider-session-release-roster-read-timeout",
                          { providerSessionId: input.providerSessionId },
                        );
                        return yield* readReleasedProviderThreads({
                          ...release,
                          recoveryCutoff: releasedAt,
                        });
                      }),
                    );
                    if (input.cancelIdleFiber !== false) {
                      yield* cancelIdleFiber(entry.idleFiber);
                    }
                    let drained: Effect.Effect<void> = Effect.void;
                    if (input.reason === "server_shutdown") {
                      yield* interruptSubscribers(entry);
                      const unit = yield* entry.runtime.scopeUnit ?? Effect.succeed(undefined);
                      // Commands a planned restart keeps would end with an agent that is asked.
                      if (unit) yield* agentScope.endLeaving?.(unit) ?? Effect.void;
                    } else {
                      const afterDrain = snapshot.pipe(
                        Effect.flatMap((threads) =>
                          Effect.forEach(
                            threads,
                            (thread) => settleReleasedWork(thread, releasedAt),
                            { discard: true },
                          ),
                        ),
                        logReleaseFailure(input.providerSessionId),
                      );
                      // A provider-announced stop ends the queue after any terminal events.
                      const cause = input.gracefulSubscribers
                        ? undefined
                        : (input.eventStreamCause ??
                          Cause.fail(
                            new ProviderAdapter.ProviderAdapterEventStreamError({
                              raisedByT3: true,
                              driver: entry.runtime.driver,
                              providerSessionId: entry.runtime.providerSessionId,
                              cause: input.detail ?? `Provider session released: ${input.reason}.`,
                            }),
                          ));
                      drained = yield* closeSubscribers(entry, afterDrain, cause);
                    }
                    const closeExit = yield* closeScopeWithin(
                      entry.scope,
                      {
                        providerSessionId: input.providerSessionId,
                        reason: input.reason,
                      },
                      input.confirmed ? 10_000 : RELEASE_SCOPE_CLOSE_TIMEOUT_MS,
                    );
                    // Not before the program had its time to close: an agent that a restart cuts
                    // off would else resume a conversation in which its tools were refused.
                    yield* revokeMcpCredentials(entry);
                    yield* Deferred.done(
                      entry.closed,
                      Option.getOrElse(closeExit, () => Exit.void),
                    );
                    const threads = yield* awaitRoster(roster);
                    const records = {
                      ...release,
                      ...(input.detail === undefined ? {} : { detail: input.detail }),
                      releasedProviderThreads: threads ?? [],
                      releasedAt,
                      onComplete: releaseLatestOpen,
                    };
                    // The provider's last events are still being saved. Settling its work before them
                    // would show a stopped subagent as running again.
                    if (input.gracefulSubscribers) {
                      yield* drained.pipe(Effect.timeoutOption("2 seconds"));
                    }
                    if (threads === null) {
                      // Keep this generation in latestOpen until the forked recovery cleanup finishes,
                      // so writeReleasedRosterEvents does not mistake our own completion for a replacement.
                      pendingGenerationUsers += 1;
                      // Some opens release the old program under the open lock. A second
                      // stalled read must not keep that lock or delay the other saves.
                      yield* snapshot.pipe(
                        Effect.flatMap((recovered) =>
                          writeReleasedBackgroundWorkEvents(recovered, releasedAt),
                        ),
                        logReleaseFailure(input.providerSessionId),
                        Effect.ensuring(releaseLatestOpen),
                        Effect.forkIn(layerScope),
                      );
                    }
                    recordCleanupHandedOff = true;
                    const recorded = yield* Effect.exit(writeReleaseRecords(records));
                    if (Exit.isFailure(recorded)) {
                      yield* retryReleaseRecords(records);
                      return yield* recorded;
                    }
                    if (input.confirmed && Option.isNone(closeExit)) {
                      return yield* new ProviderSessionReleaseError({
                        providerSessionId: input.providerSessionId,
                        reason: input.reason,
                      });
                    }
                    if (Option.isSome(closeExit) && Exit.isFailure(closeExit.value)) {
                      return yield* Effect.failCause(closeExit.value.cause);
                    }
                  }).pipe(
                    withMetrics({
                      counter: providerSessionsTotal,
                      attributes: {
                        provider: entry.runtime.driver,
                        operation: "release",
                        reason: input.reason,
                      },
                    }),
                  ),
              }),
            ([entry]) =>
              Option.match(entry, {
                onNone: () => Effect.void,
                onSome: (entry) =>
                  // Again, for a release that did not come that far.
                  revokeMcpCredentials(entry).pipe(
                    Effect.tap(() =>
                      recordCleanupHandedOff
                        ? Effect.void
                        : Effect.sync(() => {
                            const key = sessionKey(entry.runtime.providerSessionId);
                            if (latestOpen.get(key) === entry.openGeneration)
                              latestOpen.delete(key);
                          }),
                    ),
                    Effect.andThen(startScopeClose(entry.scope)),
                    Effect.flatMap((closing) =>
                      Fiber.join(closing).pipe(
                        Effect.flatMap((exit) => Deferred.done(entry.closed, exit)),
                        Effect.andThen(Effect.sync(() => releasing.delete(entry))),
                        Effect.forkDetach({ startImmediately: true }),
                      ),
                    ),
                  ),
              }),
          );
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.fail(
              new ProviderSessionReleaseError({
                providerSessionId: input.providerSessionId,
                reason: input.reason,
                cause,
              }),
            ),
          ),
          // The session leaves the live map first, so nobody else would end its program or settle
          // its records: a caller that is stopped or runs out of time leaves the release going.
          FiberSet.run(releases),
        );
      const releaseEntry = (input: Parameters<typeof startRelease>[0]) =>
        startRelease(input).pipe(Effect.flatMap(Fiber.join));

      /** Also waits for releases of the session that began before. */
      const releaseFully = (input: Parameters<typeof startRelease>[0]) =>
        Effect.gen(function* () {
          const own = yield* Effect.exit(releaseEntry(input));
          const others = [...releasing].flatMap(([{ runtime }, { fiber: release }]) =>
            runtime.providerSessionId === input.providerSessionId &&
            release.pollUnsafe() === undefined
              ? [release]
              : [],
          );
          return yield* Exit.asVoidAll([own, ...(yield* Fiber.awaitAll(others))]);
        });

      // An open connection dies when its network is gone, or when a tunnel (an interface without a
      // hardware address) takes over or ends. It usually lives on between two network cards.
      // A sandbox can forbid the list, and then no connection counts as dead.
      const areOnNetworkCards = (...addresses: ReadonlyArray<string | undefined>) =>
        Effect.sync(() => {
          const entries = Object.values(networkInterfaces()).flat();
          const cards = entries.filter((entry) => entry?.mac !== "00:00:00:00:00:00");
          return addresses.every((address) => cards.some((card) => card?.address === address));
        }).pipe(Effect.catchCause(() => Effect.succeed(true)));

      // After a network change an agent waits minutes for an answer on its dead connection. This runs
      // the idle release now, with its guards for background work, without sleeping if pinned.
      const dropIdleConnection = Effect.fn("ProviderSessionManager.dropIdleConnection")(function* (
        entry: LiveSessionEntry,
        threadId: ThreadId,
      ) {
        const { providerSessionId } = entry.runtime;
        if (
          !entry.supportsMultipleProviderThreads &&
          entry.idleFiber !== null &&
          entry.busyTurns.size === 0
        ) {
          const hasPendingWork =
            entry.runtime.hasPendingBackgroundWork === undefined
              ? false
              : yield* entry.runtime.hasPendingBackgroundWork.pipe(
                  Effect.catchCause(() => Effect.succeed(false)),
                );
          if (!hasPendingWork) {
            yield* releaseEntry({
              providerSessionId,
              reason: "idle_timeout",
              cancelIdleFiber: true,
              onlyIfIdleGeneration: entry.idleGeneration,
            }).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("orchestration-v2.driver-session.idle-release-failed", {
                  providerSessionId,
                  cause,
                }),
              ),
            );
          }
        }
        const chat = entry.chats.get(threadId);
        if (chat !== undefined) yield* unloadUnusedChat({ providerSessionId, threadId }, chat);
      });

      // Ends an idle session whose program was updated or put back, so this turn starts that one.
      // A session with work, or with another thread about to begin a turn, is kept.
      const dropReplacedProgram = Effect.fn("ProviderSessionManager.dropReplacedProgram")(
        function* (entry: LiveSessionEntry, threadId: ThreadId) {
          const { providerSessionId } = entry.runtime;
          const now = yield* Clock.currentTimeMillis;
          const othersStarting = [...entry.openedAtByThread].some(
            ([id, openedAt]) => id !== threadId && now - openedAt < TURN_BEGINS_WITHIN_MS,
          );
          if (othersStarting || entry.idleFiber === null || entry.busyTurns.size > 0) return;
          const hasPendingWork =
            entry.runtime.hasPendingBackgroundWork === undefined
              ? false
              : yield* entry.runtime.hasPendingBackgroundWork.pipe(
                  Effect.catchCause(() => Effect.succeed(true)),
                );
          if (hasPendingWork) return;
          yield* releaseEntry({
            providerSessionId,
            reason: "idle_timeout",
            cancelIdleFiber: true,
            onlyIfIdleGeneration: entry.idleGeneration,
          }).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("orchestration-v2.driver-session.idle-release-failed", {
                providerSessionId,
                cause,
              }),
            ),
          );
        },
      );

      // Annotated to break the releaseIfStillIdle <-> scheduleIdleReleaseInternal
      // inference cycle introduced by the pin re-arm below.
      const releaseIfStillIdle = (input: {
        readonly providerSessionId: ProviderSessionId;
        readonly generation: number;
      }): Effect.Effect<void> =>
        Effect.gen(function* () {
          const current = yield* Ref.get(sessions);
          const key = sessionKey(input.providerSessionId);
          const entry = current.get(key);
          if (
            entry === undefined ||
            entry.busyTurns.size > 0 ||
            entry.idleGeneration !== input.generation
          ) {
            return;
          }
          // Capture runtime identity before yielding: a replacement session
          // can reuse the same providerSessionId while this fiber is parked.
          const probedRuntime = entry.runtime;
          const warmUntil =
            probedRuntime.keepWarmHoldUntil === undefined
              ? null
              : yield* probedRuntime.keepWarmHoldUntil.pipe(Effect.orElseSucceed(() => null));
          const checkedAt = yield* Clock.currentTimeMillis;
          if (warmUntil !== null && warmUntil > checkedAt) {
            yield* Effect.sleep(Math.min(60_000, warmUntil - checkedAt));
            return yield* releaseIfStillIdle(input);
          }
          if (isSessionHeld(entry)) {
            yield* Effect.sleep(Duration.millis(idleTimeoutMs));
            return yield* releaseIfStillIdle(input);
          }
          const hasPendingRuntimeWork =
            probedRuntime.hasPendingBackgroundWork === undefined
              ? false
              : yield* probedRuntime.hasPendingBackgroundWork.pipe(
                  Effect.catchCause(() => Effect.succeed(false)),
                );
          const holdsSkillHooks =
            probedRuntime.holdsSkillHooks === undefined
              ? false
              : yield* probedRuntime.holdsSkillHooks.pipe(
                  Effect.catchCause(() => Effect.succeed(false)),
                );
          const hasPendingWork = hasPendingRuntimeWork || holdsSkillHooks;
          let silentJobs: SilentJobs | undefined;
          if (hasPendingWork) {
            const now = yield* Clock.currentTimeMillis;
            const pinnedSinceMs = entry.pinnedSinceMs ?? now;
            const silentForMs = now - entry.lastProviderActivityAtMs;
            const processBound = probedRuntime.backgroundTasksEndWithProcess === true;
            const stale = !holdsSkillHooks && processBound && silentForMs >= MAX_SILENT_JOB_MS;
            const checkCommands =
              hasPendingRuntimeWork &&
              processBound &&
              !entry.warnedAboutCommands &&
              silentForMs >= maxIdlePinMs;
            const jobs =
              (stale || checkCommands) && probedRuntime.backgroundJobs
                ? yield* probedRuntime.backgroundJobs.pipe(Effect.orElseSucceed(() => []))
                : [];
            const oldestAge = (entries: typeof jobs) =>
              entries.reduce(
                (age, job) =>
                  Math.max(age, now - (job.startedAtMs ?? entry.lastProviderActivityAtMs)),
                0,
              );
            // A process-bound job can run silently. Once a day has passed, require
            // fresh evidence from the job itself before keeping the provider.
            const live =
              stale && probedRuntime.hasLiveBackgroundProcess
                ? yield* probedRuntime.hasLiveBackgroundProcess.pipe(
                    Effect.timeout("5 seconds"),
                    Effect.catchCause(() => Effect.succeed(false)),
                  )
                : false;
            if (
              holdsSkillHooks ||
              (processBound ? !stale || live : now - pinnedSinceMs < maxIdlePinMs)
            ) {
              const commands = checkCommands ? jobs.filter((job) => job.command) : [];
              const pin = yield* Ref.modify(sessions, (latest) => {
                const latestEntry = latest.get(key);
                if (
                  latestEntry === undefined ||
                  latestEntry.busyTurns.size > 0 ||
                  latestEntry.idleGeneration !== input.generation ||
                  latestEntry.lastProviderActivityAtMs !== entry.lastProviderActivityAtMs ||
                  latestEntry.runtime !== probedRuntime
                ) {
                  return ["stale", latest] as const;
                }
                const warn = commands.length > 0 && !latestEntry.warnedAboutCommands;
                const updated = new Map(latest);
                updated.set(key, {
                  ...latestEntry,
                  pinnedSinceMs,
                  warnedAboutCommands: latestEntry.warnedAboutCommands || warn,
                });
                return [warn ? "warn" : "keep", updated] as const;
              });
              if (pin === "stale") {
                // Generation or runtime advanced while we probed pending work;
                // the current owner of the entry owns idle release.
                return;
              }
              if (pin === "warn") {
                yield* Effect.logWarning("orchestration-v2.driver-session.commands-still-running", {
                  providerSessionId: input.providerSessionId,
                  commandCount: commands.length,
                  oldestCommandAgeMs: oldestAge(commands),
                });
              }
              yield* Effect.logInfo("orchestration-v2.driver-session.idle-release-deferred", {
                providerSessionId: input.providerSessionId,
                pinnedForMs: now - pinnedSinceMs,
                ...(holdsSkillHooks ? { skillHooks: true } : {}),
              });
              // Re-check on this fiber after another idle window. Do not call
              // scheduleIdleReleaseInternal: that cancels entry.idleFiber, which
              // is this fiber, and can self-deadlock on Fiber.interrupt.
              yield* Effect.sleep(Duration.millis(idleTimeoutMs));
              return yield* releaseIfStillIdle(input);
            }
            if (stale) {
              silentJobs = {
                openGeneration: entry.openGeneration,
                lastProviderActivityAtMs: entry.lastProviderActivityAtMs,
                jobCount: jobs.length,
                oldestJobAgeMs: oldestAge(jobs),
              };
            } else {
              yield* Effect.logWarning("orchestration-v2.driver-session.idle-release-pin-expired", {
                providerSessionId: input.providerSessionId,
                pinnedForMs: now - pinnedSinceMs,
              });
            }
          }
          // hasPendingBackgroundWork yields to the adapter, so the idle
          // decision above can go stale; the generation guard revalidates
          // busyTurns and idleGeneration inside releaseEntry's atomic
          // entry removal.
          yield* releaseEntry({
            providerSessionId: input.providerSessionId,
            reason: "idle_timeout",
            cancelIdleFiber: false,
            onlyIfIdleGeneration: input.generation,
            unlessHeld: true,
            ...(silentJobs ? { silentJobs } : {}),
          }).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("orchestration-v2.driver-session.idle-release-failed", {
                providerSessionId: input.providerSessionId,
                cause,
              }),
            ),
          );
          // Kept, for example for a side chat that opened meanwhile: this is the one timer it has.
          const kept = (yield* Ref.get(sessions)).get(key)?.runtime === probedRuntime;
          if (kept) return yield* releaseIfStillIdle(input);
        });

      const withActivityError = <A, E, R>(
        providerSessionId: ProviderSessionId,
        effect: Effect.Effect<A, E, R>,
      ): Effect.Effect<A, ProviderSessionActivityError, R> =>
        effect.pipe(
          Effect.catchCause((cause) =>
            Effect.fail(
              new ProviderSessionActivityError({
                providerSessionId,
                cause,
              }),
            ),
          ),
        );

      // A server-side idle check may reset the idle timer, never the job's silence budget.
      const scheduleIdleReleaseInternal = (
        providerSessionId: ProviderSessionId,
        options?: { readonly providerActivity?: boolean },
      ) =>
        Effect.gen(function* () {
          const key = sessionKey(providerSessionId);
          const current = yield* Ref.get(sessions);
          const entry = current.get(key);
          if (entry === undefined || entry.busyTurns.size > 0) {
            return;
          }

          const generation = entry.idleGeneration + 1;
          const idleFiber = yield* Effect.sleep(Duration.millis(idleTimeoutMs)).pipe(
            Effect.andThen(releaseIfStillIdle({ providerSessionId, generation })),
            Effect.forkIn(layerScope),
          );
          const lastActivityAtMs = yield* Clock.currentTimeMillis;
          const fiberToCancel = yield* Ref.modify(sessions, (latest) => {
            const latestEntry = latest.get(key);
            if (
              latestEntry === undefined ||
              latestEntry.runtime !== entry.runtime ||
              latestEntry.busyTurns.size > 0 ||
              latestEntry.idleGeneration !== entry.idleGeneration
            ) {
              return [idleFiber, latest] as const;
            }
            const updated = new Map(latest);
            updated.set(key, {
              ...latestEntry,
              idleGeneration: generation,
              idleFiber,
              lastActivityAtMs,
              ...(options?.providerActivity === true ? { pinnedSinceMs: null } : {}),
            });
            return [latestEntry.idleFiber, updated] as const;
          });
          yield* cancelIdleFiber(fiberToCancel);
        });

      if (Option.isSome(serverSettings)) {
        const changes = yield* serverSettings.value.subscribeChanges;
        yield* changes.pipe(
          Stream.runForEach((settings) =>
            Effect.gen(function* () {
              if (settings.keepIdleClaudeChatsWarm) return;
              const now = yield* Clock.currentTimeMillis;
              for (const entry of (yield* Ref.get(sessions)).values()) {
                if (
                  entry.runtime.keepWarmHoldUntil !== undefined &&
                  entry.busyTurns.size === 0 &&
                  now - entry.lastActivityAtMs >= idleTimeoutMs
                ) {
                  yield* releaseIfStillIdle({
                    providerSessionId: entry.runtime.providerSessionId,
                    generation: entry.idleGeneration,
                  });
                }
              }
            }),
          ),
          Effect.forkIn(layerScope),
        );
      }

      const scheduleIdleRelease = (providerSessionId: ProviderSessionId) =>
        withActivityError(providerSessionId, scheduleIdleReleaseInternal(providerSessionId));

      // Busy turns do not schedule an idle timer; skip cloning the sessions map on every chunk.
      const activityIsRecent = (
        entry: LiveSessionEntry,
        nowMs: number,
        providerActivity: boolean,
      ) =>
        entry.busyTurns.size > 0 &&
        nowMs - entry.lastActivityAtMs < 500 &&
        (!providerActivity || nowMs - entry.lastProviderActivityAtMs < 500);

      const touchActivity = (
        providerSessionId: ProviderSessionId,
        options?: { readonly providerActivity?: boolean },
      ) =>
        withActivityError(
          providerSessionId,
          Effect.gen(function* () {
            const lastActivityAtMs = yield* Clock.currentTimeMillis;
            const key = sessionKey(providerSessionId);
            const current = yield* Ref.get(sessions);
            const existing = current.get(key);
            if (
              existing === undefined ||
              activityIsRecent(existing, lastActivityAtMs, options?.providerActivity === true)
            )
              return;
            yield* Ref.update(sessions, (latest) => {
              const entry = latest.get(key);
              if (entry === undefined) {
                return latest;
              }
              const updated = new Map(latest);
              updated.set(key, {
                ...entry,
                lastActivityAtMs,
                ...(options?.providerActivity === true
                  ? { lastProviderActivityAtMs: lastActivityAtMs }
                  : {}),
              });
              return updated;
            });
            yield* scheduleIdleReleaseInternal(providerSessionId, options);
          }),
        );

      /** Returns the runtime the thread was attached to, or undefined if it already was. */
      const attachThread = (input: {
        readonly providerSessionId: ProviderSessionId;
        readonly threadId: ThreadId;
      }) =>
        withActivityError(
          input.providerSessionId,
          Ref.modify(sessions, (current) => {
            const entry = current.get(sessionKey(input.providerSessionId));
            if (entry === undefined || entry.attachedThreadIds.has(input.threadId)) {
              return [undefined, current] as const;
            }
            const updated = new Map(current);
            updated.set(sessionKey(input.providerSessionId), {
              ...entry,
              attachedThreadIds: new Set([...entry.attachedThreadIds, input.threadId]),
            });
            return [entry.runtime, updated] as const;
          }),
        );

      /**
       * Undoes an attach to `runtime`. A replacement session that reopened under
       * the same id since is left alone.
       */
      const removeThreadAttachment = (input: {
        readonly providerSessionId: ProviderSessionId;
        readonly threadId: ThreadId;
        readonly runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime;
        /** The credential the session had on record for the thread before the attach. */
        readonly mcpCredentialId: string | undefined;
      }) =>
        Ref.update(sessions, (current) => {
          const key = sessionKey(input.providerSessionId);
          const entry = current.get(key);
          if (
            entry === undefined ||
            entry.runtime !== input.runtime ||
            !entry.attachedThreadIds.has(input.threadId)
          ) {
            return current;
          }
          const attachedThreadIds = new Set(entry.attachedThreadIds);
          attachedThreadIds.delete(input.threadId);
          const loadedProviderThreadKeyByThread = new Map(entry.loadedProviderThreadKeyByThread);
          loadedProviderThreadKeyByThread.delete(input.threadId);
          const mcpCredentialIdByThread = new Map(entry.mcpCredentialIdByThread);
          if (mcpCredentialIdByThread.get(input.threadId) !== input.mcpCredentialId) {
            mcpCredentialIdByThread.delete(input.threadId);
          }
          const updated = new Map(current);
          updated.set(key, {
            ...entry,
            attachedThreadIds,
            loadedProviderThreadKeyByThread,
            mcpCredentialIdByThread,
          });
          return updated;
        });

      /**
       * Puts the credential a session uses for a thread on record, or takes it off without one, and
       * revokes the one it had unless another session holds that. In one go: stopped in between,
       * nobody would know of it.
       */
      const recordMcpCredential = (input: {
        readonly providerSessionId: ProviderSessionId;
        readonly threadId: ThreadId;
        readonly runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime;
        readonly mcpCredentialId: string | undefined;
      }) =>
        Ref.modify(sessions, (current) => {
          const key = sessionKey(input.providerSessionId);
          const entry = current.get(key);
          const previous = entry?.mcpCredentialIdByThread.get(input.threadId);
          if (entry?.runtime !== input.runtime || previous === input.mcpCredentialId) {
            return [undefined, current] as const;
          }
          const mcpCredentialIdByThread = new Map(entry.mcpCredentialIdByThread);
          if (input.mcpCredentialId === undefined) mcpCredentialIdByThread.delete(input.threadId);
          else mcpCredentialIdByThread.set(input.threadId, input.mcpCredentialId);
          return [
            previous,
            new Map(current).set(key, { ...entry, mcpCredentialIdByThread }),
          ] as const;
        }).pipe(
          Effect.flatMap((previous) =>
            previous === undefined
              ? Effect.void
              : revokeUnheldMcpCredential(input.threadId, previous),
          ),
          Effect.uninterruptible,
        );

      const isProviderThreadLoaded = (input: {
        readonly providerSessionId: ProviderSessionId;
        readonly threadId: ThreadId;
        readonly providerThreadKey: string;
      }) =>
        Ref.get(sessions).pipe(
          Effect.map(
            (current) =>
              current
                .get(sessionKey(input.providerSessionId))
                ?.loadedProviderThreadKeyByThread.get(input.threadId) === input.providerThreadKey,
          ),
        );

      /** Without a key, its next turn has to load it. */
      const markProviderThreadLoaded = (input: {
        readonly runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime;
        readonly threadId: ThreadId;
        readonly providerThreadKey: string | undefined;
      }) =>
        Ref.update(sessions, (current) => {
          const key = sessionKey(input.runtime.providerSessionId);
          const entry = current.get(key);
          if (entry?.runtime !== input.runtime || !entry.attachedThreadIds.has(input.threadId)) {
            return current;
          }
          const loadedProviderThreadKeyByThread = new Map(entry.loadedProviderThreadKeyByThread);
          if (input.providerThreadKey === undefined)
            loadedProviderThreadKeyByThread.delete(input.threadId);
          else loadedProviderThreadKeyByThread.set(input.threadId, input.providerThreadKey);
          const updated = new Map(current);
          updated.set(key, { ...entry, loadedProviderThreadKeyByThread });
          return updated;
        });

      const writeAttachment = Effect.fnUntraced(function* (
        runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime,
        threadId: ThreadId,
      ) {
        const { providerSessionId } = runtime;
        // A close can finish while this write waits for storage. Check inside the
        // transaction, then again before handing the runtime back to the caller.
        const attached = () => {
          const live = Ref.getUnsafe(sessions).get(sessionKey(providerSessionId));
          return live?.runtime === runtime && live.attachedThreadIds.has(threadId);
        };
        yield* withActivityError(
          providerSessionId,
          writeProviderSessionEvents({
            runtime,
            threadIds: [threadId],
            type: "provider-session.attached",
            payload: runtime.providerSession,
            onlyIfLatest: attached,
          }),
        );
        if (!attached()) return yield* new ProviderSessionActivityError({ providerSessionId });
      });

      const ensureThreadAttached = (input: {
        readonly runtime?: ProviderAdapter.ProviderAdapterV2SessionRuntime;
        readonly providerSessionId: ProviderSessionId;
        readonly threadId: ThreadId;
        readonly providerInstanceId: ProviderInstanceId;
        /** The provider thread it is about to use, which then stays loaded. */
        readonly providerThread?: OrchestrationV2ProviderThread | undefined;
        /** It goes on to load one, and says when it is through. */
        readonly loads?: boolean;
        readonly access?: AgentAccess | undefined;
      }) =>
        Effect.suspend(() => {
          let attachedTo: ProviderAdapter.ProviderAdapterV2SessionRuntime | undefined;
          let recordedBefore: string | undefined;
          // The whole attach, including undoing a failed one, holds the
          // thread's lock: a concurrent attach of the same thread waits, so it
          // never sees an attachment that this call is about to roll back.
          const attach = Effect.fnUntraced(function* (setup: SessionSetup) {
            const attached = yield* attachThread(input).pipe(
              // Recorded with no gap for an interrupt: cleanup undoes only an
              // attach this call made, never one an earlier open made.
              Effect.tap((runtime) =>
                Effect.sync(() => {
                  attachedTo = runtime;
                  recordedBefore = Ref.getUnsafe(sessions)
                    .get(sessionKey(input.providerSessionId))
                    ?.mcpCredentialIdByThread.get(input.threadId);
                }),
              ),
              Effect.uninterruptible,
            );
            // The program can still use the one it had for this thread.
            const live = Ref.getUnsafe(sessions).get(sessionKey(input.providerSessionId));
            const recorded = live?.mcpCredentialIdByThread.get(input.threadId);
            if (recorded !== undefined) yield* useMcpSession(input.threadId, recorded);
            // An idle thread lost its credential when it was unloaded, though it stays attached. So
            // did one that was archived meanwhile, while it was starting for example.
            const hasCredential = recorded !== undefined && mcpConfigs.has(recorded);
            const unprepared =
              attached ??
              (hasCredential || options.configureMcp === false ? undefined : live?.runtime);
            if (unprepared !== undefined) {
              const prepared = yield* prepareMcpSession(
                input.providerSessionId,
                unprepared.driver,
                setup,
                { recorded, access: input.access },
              );
              const { mcpCredentialId, fingerprint } = prepared;
              if (mcpCredentialId !== undefined) {
                yield* recordMcpCredential({ ...input, runtime: unprepared, mcpCredentialId });
              }
              if (fingerprint !== undefined) {
                yield* Ref.update(sessions, (current) => {
                  const key = sessionKey(input.providerSessionId);
                  const entry = current.get(key);
                  if (entry === undefined) return current;
                  const toolsFingerprintByThread = new Map(entry.toolsFingerprintByThread);
                  toolsFingerprintByThread.set(input.threadId, fingerprint);
                  return new Map(current).set(key, { ...entry, toolsFingerprintByThread });
                });
              }
            }
            if (attached !== undefined) yield* writeAttachment(attached, input.threadId);
          });
          return threadAttachment.withLock(
            threadAttachmentKey(input),
            // The entry's own record (written above while the thread is attached) holds the
            // credential after this, unless the attach was undone.
            whileSetUp(
              { threadId: input.threadId, instanceId: input.providerInstanceId },
              (setup) =>
                attach(setup).pipe(
                  // An interrupted attach is undone too, so the next attach writes
                  // the attachment instead of finding the thread already attached.
                  Effect.onError(() =>
                    attachedTo === undefined
                      ? Effect.void
                      : removeThreadAttachment({
                          ...input,
                          runtime: attachedTo,
                          mcpCredentialId: recordedBefore,
                        }),
                  ),
                ),
              Effect.void,
            ).pipe(
              // Before its thread is resumed or given a turn, so that it is not unloaded in between.
              Effect.ensuring(useChat(input, input.providerThread, input.loads)),
            ),
          );
        });

      const markBusy = (providerSessionId: ProviderSessionId, turnKey: string) =>
        withActivityError(
          providerSessionId,
          Effect.gen(function* () {
            const key = sessionKey(providerSessionId);
            const now = yield* Clock.currentTimeMillis;
            const idleFiber = yield* Ref.modify(
              sessions,
              (
                current,
              ): readonly [Fiber.Fiber<void> | null | false, Map<string, LiveSessionEntry>] => {
                const entry = current.get(key);
                if (entry === undefined) {
                  return [false as const, current] as const;
                }
                const updated = new Map(current);
                updated.set(key, {
                  ...entry,
                  busyTurns: new Set(entry.busyTurns).add(turnKey),
                  turnBeganAt: now,
                  idleFiber: null,
                  lastActivityAtMs: now,
                  lastProviderActivityAtMs: now,
                  warnedAboutCommands: false,
                  pinnedSinceMs: null,
                });
                return [entry.idleFiber, updated] as const;
              },
            );
            if (idleFiber === false)
              return yield* new ProviderSessionActivityError({ providerSessionId });
            yield* cancelIdleFiber(idleFiber);
          }),
        );

      // Clearing a turn that is not marked busy (one whose failed start already
      // cleared it, or a subagent turn the manager never started) only
      // records activity.
      const markIdle = (
        providerSessionId: ProviderSessionId,
        providerThreadId: ProviderThreadId,
        runOrdinal: number,
        keyToClear = busyTurnKey(providerThreadId, runOrdinal),
      ) =>
        withActivityError(
          providerSessionId,
          Effect.gen(function* () {
            const key = sessionKey(providerSessionId);
            const now = yield* Clock.currentTimeMillis;
            yield* Ref.update(sessions, (current) => {
              const entry = current.get(key);
              if (entry === undefined) {
                return current;
              }
              const busyTurns = new Set(entry.busyTurns);
              busyTurns.delete(keyToClear);
              const updated = new Map(current);
              updated.set(key, {
                ...entry,
                busyTurns,
                lastActivityAtMs: now,
                lastProviderActivityAtMs: now,
              });
              return updated;
            });
            yield* scheduleIdleReleaseInternal(providerSessionId);
            for (const chat of Ref.getUnsafe(sessions).get(key)?.chats.values() ?? []) {
              if (hasLoaded(chat, ({ id }) => id === providerThreadId)) chat.usedAtMs = now;
            }
          }),
        );

      const hasBusyTurn = (entry: LiveSessionEntry, providerThreadId: ProviderThreadId) => {
        const prefix = busyTurnPrefix(providerThreadId);
        for (const turnKey of entry.busyTurns) {
          if (turnKey.startsWith(prefix)) return true;
        }
        return false;
      };

      const hasLoaded = (
        chat: SharedChat,
        matches: (providerThread: OrchestrationV2ProviderThread) => boolean,
      ) => [...chat.loaded.values()].some(matches);

      interface ChatInSession {
        readonly providerSessionId: ProviderSessionId;
        readonly threadId: ThreadId;
      }
      /**
       * Notes that a chat uses its shared process, and with which thread. The process never goes
       * idle while one of its chats is in use, so each has an idle window of its own: `watchChat`
       * looks after it from its first use, whatever is stopped in between. A use that `goesOn`
       * lasts until this is called again.
       */
      const useChat = (
        input: ChatInSession & {
          readonly runtime?: ProviderAdapter.ProviderAdapterV2SessionRuntime;
        },
        providerThread?: OrchestrationV2ProviderThread,
        goesOn = false,
      ): Effect.Effect<void> =>
        Effect.flatMap(Clock.currentTimeMillis, (now) => {
          const entry = Ref.getUnsafe(sessions).get(sessionKey(input.providerSessionId));
          if (
            entry === undefined ||
            (input.runtime !== undefined && input.runtime !== entry.runtime) ||
            !entry.supportsMultipleProviderThreads ||
            entry.exposedRuntime.unloadThread === undefined
          ) {
            return Effect.void;
          }
          const known = entry.chats.get(input.threadId);
          const chat = known ?? { loaded: new Map(), usedAtMs: now };
          chat.usedAtMs = goesOn ? Infinity : now;
          const nativeId = providerThread?.nativeThreadRef?.nativeId;
          if (nativeId != null) chat.loaded.set(nativeId, providerThread!);
          if (known !== undefined) return Effect.void;
          entry.chats.set(input.threadId, chat);
          return Effect.asVoid(Effect.forkIn(watchChat(input, entry.chats, chat), entry.scope));
        }).pipe(Effect.uninterruptible);

      /**
       * Unloads a chat that was not used for the idle window, and looks again every window until
       * the process has nothing of it any more. Its next turn's resume loads it again.
       */
      const watchChat = (
        input: ChatInSession,
        chats: Map<ThreadId, SharedChat>,
        chat: SharedChat,
      ): Effect.Effect<void> =>
        Effect.gen(function* () {
          let wait = idleTimeoutMs;
          while (true) {
            yield* Effect.sleep(Duration.millis(wait));
            const { usedAtMs } = chat;
            const left = usedAtMs + idleTimeoutMs - (yield* Clock.currentTimeMillis);
            const done =
              left <= 0 && !isHeld(input.threadId) && (yield* unloadUnusedChat(input, chat));
            // Used again since, it still needs this.
            if (done && chat.usedAtMs === usedAtMs) {
              chats.delete(input.threadId);
              return;
            }
            wait = left > 0 ? Math.min(left, idleTimeoutMs) : idleTimeoutMs;
          }
        });

      /**
       * Whether another chat has a thread loaded in the process for itself, such as one this chat
       * gave a task to. It relies on that, and its own idle timer unloads it.
       */
      const isLoadedForOtherChat = (
        entry: LiveSessionEntry,
        threadId: ThreadId,
        { appThreadId }: OrchestrationV2ProviderThread,
      ) =>
        appThreadId !== null &&
        appThreadId !== threadId &&
        entry.attachedThreadIds.has(appThreadId);

      const latestOf = (entry: LiveSessionEntry) =>
        Ref.getUnsafe(sessions).get(sessionKey(entry.runtime.providerSessionId)) ?? entry;

      /** The native threads of a shared process a turn, command or subagent goes on with. */
      const workingNativeThreads = (
        entry: LiveSessionEntry,
        threadId: ThreadId,
        providerThreads: ReadonlyArray<OrchestrationV2ProviderThread>,
      ) =>
        Effect.filter(providerThreads, (thread) =>
          isLoadedForOtherChat(entry, threadId, thread)
            ? Effect.succeed(false)
            : hasBusyTurn(entry, thread.id)
              ? Effect.succeed(true)
              : (entry.runtime.hasPendingBackgroundWorkForThread?.(thread) ??
                entry.runtime.hasPendingBackgroundWork ??
                Effect.succeed(false)),
        ).pipe(Effect.catchCause(() => Effect.succeed(providerThreads)));

      /** False when the process refused it. */
      const unloadNativeThread = (
        entry: LiveSessionEntry,
        threadId: ThreadId,
        providerThread: OrchestrationV2ProviderThread,
      ) =>
        Effect.suspend(() => {
          if (isLoadedForOtherChat(latestOf(entry), threadId, providerThread)) return Effect.void;
          return markProviderThreadLoaded({
            runtime: entry.runtime,
            threadId,
            providerThreadKey: undefined,
          }).pipe(
            Effect.andThen(entry.exposedRuntime.unloadThread?.({ providerThread }) ?? Effect.void),
          );
        }).pipe(
          // Bounded so a wedged provider cannot hold up the thread's next attach.
          Effect.timeout(UNLOAD_THREAD_TIMEOUT_MS),
          Effect.as(true),
          Effect.catchCause((cause) =>
            Effect.logWarning("orchestration-v2.driver-session.unload-failed", {
              providerSessionId: entry.runtime.providerSessionId,
              threadId,
              providerThreadId: providerThread.id,
              cause,
            }).pipe(Effect.as(false)),
          ),
        );

      /**
       * Unloads what a shared process has of a chat that is not in use, and then ends its tools:
       * the process closed them with it, and gets new ones should it come back. The process can go
       * on for weeks with others. False while something of the chat still works there, could not
       * be unloaded, or is a subagent that stays, with the credential it started with: for a later
       * turn to ask again, or because its own chat goes on.
       *
       * A chat that is `leaving` with this takes what still works with it. Without a thread to
       * unload, nobody knows what the process does with the tools it was given. They stay for a
       * chat that comes back within the idle window.
       */
      const unloadChat = (entry: LiveSessionEntry, threadId: ThreadId, leaving = false) =>
        Effect.gen(function* () {
          const own = entry.chats.get(threadId)?.loaded ?? new Map();
          const subagents = yield* (
            entry.runtime.loadedSubagents?.(threadId) ?? Effect.succeed([])
          ).pipe(
            Effect.timeout(UNLOAD_THREAD_TIMEOUT_MS),
            // Not told, so there can be some.
            Effect.catchCause(() => Effect.succeed(undefined)),
          );
          const providerThreads = new Map(own);
          for (const thread of entry.attachedThreadIds.has(threadId) ? [] : (subagents ?? [])) {
            providerThreads.set(thread.nativeThreadRef?.nativeId ?? "", thread);
          }
          const working = yield* workingNativeThreads(entry, threadId, [
            ...providerThreads.values(),
          ]);
          let left = subagents === undefined || (leaving && providerThreads.size === 0);
          for (const [nativeId, thread] of providerThreads) {
            const works = working.includes(thread);
            const unloaded =
              (leaving || !works) && (yield* unloadNativeThread(entry, threadId, thread));
            if (unloaded && !works) own.delete(nativeId);
            else left = true;
          }
          const latest = latestOf(entry);
          left ||= !!subagents?.some(
            (thread) =>
              entry.attachedThreadIds.has(threadId) ||
              isLoadedForOtherChat(latest, threadId, thread),
          );
          if (isHeld(threadId)) return false;
          if (Option.isSome(commandRelay) && (leaving || working.length === 0)) {
            yield* commandRelay.value.close(threadId);
          }
          if (left) return false;
          yield* recordMcpCredential({
            providerSessionId: entry.runtime.providerSessionId,
            threadId,
            runtime: entry.runtime,
            mcpCredentialId: undefined,
          });
          return true;
        });

      /** `unloadChat`, unless the chat is used again before its turn comes. */
      const unloadUnusedChat = (input: ChatInSession, chat: SharedChat) =>
        Effect.suspend(() => {
          const { usedAtMs } = chat;
          return threadAttachment.withLock(
            threadAttachmentKey(input),
            Effect.suspend(() => {
              const entry = Ref.getUnsafe(sessions).get(sessionKey(input.providerSessionId));
              if (entry?.chats.get(input.threadId) !== chat) return Effect.succeed(true);
              return chat.usedAtMs === usedAtMs
                ? unloadChat(entry, input.threadId)
                : Effect.succeed(false);
            }),
          );
        });

      /**
       * Releases idle finished leaf subagents early ONLY under real host memory
       * pressure, oldest-idle first, never touching any chat whose agent scope
       * still holds live processes other than the agent itself.
       */
      const reclaimIdleLeafSubagentsUnderMemoryPressure: Effect.Effect<void> = Effect.gen(
        function* () {
          const now = yield* Clock.currentTimeMillis;
          const current = yield* Ref.get(sessions);
          type PressureCandidate =
            | {
                readonly kind: "session";
                readonly providerSessionId: ProviderSessionId;
                readonly runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime;
                readonly idleGeneration: number;
                readonly idleSinceMs: number;
              }
            | {
                readonly kind: "thread";
                readonly providerSessionId: ProviderSessionId;
                readonly threadId: ThreadId;
                readonly chat: SharedChat;
                readonly idleSinceMs: number;
              };
          const candidates: Array<PressureCandidate> = [];
          for (const entry of current.values()) {
            if (entry.runtime.canResumeAfterRelease === false) continue;
            if (entry.supportsMultipleProviderThreads) {
              if (entry.exposedRuntime.unloadThread === undefined) continue;
              for (const [threadId, chat] of entry.chats) {
                if (
                  chat.loaded.size === 0 ||
                  now - chat.usedAtMs < subagentIdleTimeoutMs ||
                  !entry.attachedThreadIds.has(threadId) ||
                  hasLoaded(chat, ({ id }) => hasBusyTurn(entry, id))
                ) {
                  continue;
                }
                candidates.push({
                  kind: "thread",
                  providerSessionId: entry.runtime.providerSessionId,
                  threadId,
                  chat,
                  idleSinceMs: chat.usedAtMs,
                });
              }
            } else if (
              entry.busyTurns.size === 0 &&
              entry.attachedThreadIds.size > 0 &&
              now - entry.lastActivityAtMs >= subagentIdleTimeoutMs
            ) {
              candidates.push({
                kind: "session",
                providerSessionId: entry.runtime.providerSessionId,
                runtime: entry.runtime,
                idleGeneration: entry.idleGeneration,
                idleSinceMs: entry.lastActivityAtMs,
              });
            }
          }
          if (candidates.length === 0) return;

          // Oldest-idle first.
          candidates.sort((left, right) => left.idleSinceMs - right.idleSinceMs);

          let pressure = yield* readMemoryPressure.pipe(
            Effect.catchCause(() => Effect.succeed(null)),
          );
          if (pressure === null) return;

          let releasedCount = 0;
          for (const candidate of candidates) {
            if (releasedCount > 0) {
              pressure = yield* readMemoryPressure.pipe(
                Effect.catchCause(() => Effect.succeed(null)),
              );
              if (pressure === null) break;
            }
            if (candidate.kind === "session") {
              const latest = (yield* Ref.get(sessions)).get(
                sessionKey(candidate.providerSessionId),
              );
              const checkedAt = yield* Clock.currentTimeMillis;
              if (
                latest === undefined ||
                latest.runtime !== candidate.runtime ||
                latest.busyTurns.size > 0 ||
                latest.idleGeneration !== candidate.idleGeneration ||
                latest.attachedThreadIds.size === 0 ||
                checkedAt - latest.lastActivityAtMs < subagentIdleTimeoutMs
              ) {
                continue;
              }
              const warmUntil =
                latest.runtime.keepWarmHoldUntil === undefined
                  ? null
                  : yield* latest.runtime.keepWarmHoldUntil.pipe(Effect.orElseSucceed(() => null));
              if (warmUntil !== null && warmUntil > checkedAt) continue;

              let allEligible = true;
              for (const threadId of latest.attachedThreadIds) {
                if (!(yield* isFinishedLeafSubagent(threadId))) {
                  allEligible = false;
                  break;
                }
              }
              if (!allEligible) continue;

              const hasPendingWork =
                latest.runtime.hasPendingBackgroundWork === undefined
                  ? false
                  : yield* latest.runtime.hasPendingBackgroundWork.pipe(
                      Effect.catchCause(() => Effect.succeed(true)),
                    );
              if (hasPendingWork) continue;

              let hasExtraProcesses = false;
              for (const threadId of latest.attachedThreadIds) {
                if (yield* hasExtraLiveProcesses(threadId)) {
                  hasExtraProcesses = true;
                  break;
                }
              }
              if (hasExtraProcesses) continue;

              const idleForMs = (yield* Clock.currentTimeMillis) - latest.lastActivityAtMs;
              yield* Effect.logInfo("orchestration-v2.driver-session.memory-pressure-release", {
                providerSessionId: candidate.providerSessionId,
                threadIds: [...latest.attachedThreadIds],
                idleForMs,
                reason: pressure.reason,
              });
              const released = yield* releaseEntry({
                providerSessionId: candidate.providerSessionId,
                reason: "idle_timeout",
                detail: `Released early under memory pressure: ${pressure.reason}`,
                onlyIfIdleGeneration: candidate.idleGeneration,
                unlessHeld: true,
              }).pipe(
                Effect.as(true),
                Effect.catchCause((cause) =>
                  Effect.logWarning(
                    "orchestration-v2.driver-session.memory-pressure-release-failed",
                    {
                      providerSessionId: candidate.providerSessionId,
                      reason: pressure?.reason,
                      cause,
                    },
                  ).pipe(Effect.as(false)),
                ),
              );
              if (released) releasedCount += 1;
            } else {
              const { providerSessionId, threadId, chat, idleSinceMs } = candidate;
              const latest = (yield* Ref.get(sessions)).get(sessionKey(providerSessionId));
              if (
                latest?.chats.get(threadId) !== chat ||
                chat.usedAtMs !== idleSinceMs ||
                hasLoaded(chat, ({ id }) => hasBusyTurn(latest, id))
              ) {
                continue;
              }
              if (!(yield* isFinishedLeafSubagent(threadId))) continue;
              if (yield* hasExtraLiveProcesses(threadId)) continue;
              const idleForMs = (yield* Clock.currentTimeMillis) - idleSinceMs;
              if (chat.usedAtMs !== idleSinceMs) continue;
              if (yield* unloadUnusedChat({ providerSessionId, threadId }, chat)) {
                yield* Effect.logInfo("orchestration-v2.driver-thread.memory-pressure-unload", {
                  providerSessionId,
                  threadId,
                  idleForMs,
                  reason: pressure.reason,
                });
                releasedCount += 1;
              }
            }
          }
        },
      ).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.failCause(cause)
            : Effect.logWarning("orchestration-v2.memory-pressure-reclaim-failed", { cause }),
        ),
      );

      if (subagentIdleTimeoutMs < idleTimeoutMs) {
        yield* Effect.sleep(Duration.millis(memoryPressureCheckIntervalMs)).pipe(
          Effect.andThen(reclaimIdleLeafSubagentsUnderMemoryPressure),
          Effect.forever,
          Effect.forkIn(layerScope),
        );
      }

      const observeActivity = (
        providerSessionId: ProviderSessionId,
        activity: Effect.Effect<void, ProviderSessionActivityError>,
      ) =>
        activity.pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("orchestration-v2.driver-session.activity-failed", {
              providerSessionId,
              cause,
            }),
          ),
        );

      const makeEventSubscription = (
        subscribers: ProviderSessionEventSubscribers,
        accept?: SessionSubscriber["accept"],
      ): Effect.Effect<ProviderAdapter.ProviderAdapterV2EventSubscription> =>
        Effect.gen(function* () {
          const queue = yield* Queue.dropping<
            ProviderAdapter.ProviderAdapterV2Event,
            ProviderAdapter.ProviderAdapterV2Error | Cause.Done
          >(PROVIDER_EVENT_SUBSCRIBER_CAPACITY);
          const subscriberId = yield* Ref.getAndUpdate(nextSubscriberId, (value) => value + 1);
          yield* Ref.update(subscribers, (current) => {
            const updated = new Map(current);
            updated.set(subscriberId, { queue, accept });
            return updated;
          });
          const close = Ref.modify(subscribers, (current) => {
            if (!current.has(subscriberId)) {
              return [false, current] as const;
            }
            const updated = new Map(current);
            updated.delete(subscriberId);
            return [true, updated] as const;
          }).pipe(
            Effect.flatMap((removed) =>
              removed
                ? Queue.clear(queue).pipe(
                    Effect.ignore,
                    Effect.andThen(Queue.end(queue)),
                    Effect.asVoid,
                  )
                : Effect.void,
            ),
            // Run failure handling must not wait on cleanup.
            Effect.andThen(
              Effect.suspend(() => {
                const cleanup = subscriberReleaseCleanup.get(queue);
                subscriberReleaseCleanup.delete(queue);
                return cleanup === undefined
                  ? Effect.void
                  : Effect.forkIn(layerScope)(cleanup).pipe(Effect.asVoid);
              }),
            ),
          );
          const events = Stream.fromQueue(queue).pipe(Stream.ensuring(close));
          return { events, close } satisfies ProviderAdapter.ProviderAdapterV2EventSubscription;
        });

      const decorateRuntime = (
        runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime,
        eventSubscribers: ProviderSessionEventSubscribers,
      ): ProviderAdapter.ProviderAdapterV2SessionRuntime => {
        const providerSessionId = runtime.providerSessionId;
        const subscribeEvents = makeEventSubscription(eventSubscribers);
        const withOwnTools = withOwnMcpSession(providerSessionId);
        /**
         * Runs what makes the program load a native thread for an app thread. The thread is then
         * unloaded once it is idle, also when no turn follows.
         */
        const loading = <A>(
          threadId: ThreadId,
          providerThread: OrchestrationV2ProviderThread | undefined,
          load: Effect.Effect<A, ProviderAdapter.ProviderAdapterV2Error>,
          loaded: (result: A) => OrchestrationV2ProviderThread,
        ) =>
          Effect.uninterruptibleMask((restore) =>
            restore(
              observeActivity(
                providerSessionId,
                ensureThreadAttached({
                  runtime,
                  providerSessionId,
                  threadId,
                  providerInstanceId: runtime.instanceId,
                  providerThread,
                  loads: true,
                }),
              ).pipe(Effect.andThen(load)),
            ).pipe(
              Effect.onExit((exit) =>
                useChat(
                  { runtime, providerSessionId, threadId },
                  Exit.isSuccess(exit) ? loaded(exit.value) : undefined,
                ),
              ),
            ),
          );
        const sameThread = (providerThread: OrchestrationV2ProviderThread) => providerThread;
        // Every provider's turn operations pass through here, so this is where they are
        // counted. Only turn starts are timed: until the provider accepts the turn.
        const turnMetrics = (operation: string, model?: string) =>
          withMetrics({
            counter: providerTurnsTotal,
            ...(operation === "send" ? { timer: providerTurnDuration } : {}),
            attributes: {
              provider: runtime.driver,
              operation,
              modelFamily: normalizeModelMetricLabel(model),
            },
          });
        const exposed = {
          ...runtime,
          subscribeEvents,
          subscribeFilteredEvents: (accept) => makeEventSubscription(eventSubscribers, accept),
          events: Stream.unwrap(
            subscribeEvents.pipe(Effect.map((subscription) => subscription.events)),
          ),
          ensureThread: (input) =>
            loading(
              input.threadId,
              undefined,
              withOwnTools(runtime.ensureThread(input)),
              sameThread,
            ).pipe(
              Effect.tap((providerThread) =>
                markProviderThreadLoaded({
                  runtime,
                  threadId: input.threadId,
                  providerThreadKey: providerThreadLoadKey({
                    providerThread,
                    modelSelection: input.modelSelection,
                    runtimePolicy: input.runtimePolicy,
                  }),
                }),
              ),
            ),
          resumeThread: (input) => {
            const threadId = input.threadId ?? input.providerThread.appThreadId;
            if (threadId === null || threadId === undefined) {
              return withOwnTools(runtime.resumeThread(input));
            }
            const providerThreadKey = providerThreadLoadKey({
              providerThread: input.providerThread,
              ...(input.modelSelection === undefined
                ? {}
                : { modelSelection: input.modelSelection }),
              ...(input.runtimePolicy === undefined ? {} : { runtimePolicy: input.runtimePolicy }),
            });
            return loading(
              threadId,
              input.providerThread,
              isProviderThreadLoaded({ providerSessionId, threadId, providerThreadKey }).pipe(
                Effect.flatMap((loaded) =>
                  loaded && runtime.canReuseLoadedThread?.(input.providerThread) !== false
                    ? Effect.succeed(input.providerThread)
                    : Effect.gen(function* () {
                        const loadedAt = yield* DateTime.now;
                        const resumed = yield* withOwnTools(runtime.resumeThread(input));
                        const entry = (yield* Ref.get(sessions)).get(sessionKey(providerSessionId));
                        if (entry?.runtime === runtime) {
                          yield* settleLeftoverSubagents(runtime, threadId, resumed, loadedAt).pipe(
                            Effect.ignore({ log: true }),
                            Effect.forkIn(entry.scope),
                          );
                        }
                        return resumed;
                      }),
                ),
              ),
              sameThread,
            ).pipe(
              Effect.tap((providerThread) =>
                markProviderThreadLoaded({
                  runtime,
                  threadId,
                  providerThreadKey: providerThreadLoadKey({
                    providerThread,
                    ...(input.modelSelection === undefined
                      ? {}
                      : { modelSelection: input.modelSelection }),
                    ...(input.runtimePolicy === undefined
                      ? {}
                      : { runtimePolicy: input.runtimePolicy }),
                  }),
                }),
              ),
            );
          },
          forkThread: (input) =>
            loading(
              input.targetThreadId,
              undefined,
              withOwnTools(runtime.forkThread(input)),
              sameThread,
            ).pipe(
              Effect.tap((providerThread) =>
                markProviderThreadLoaded({
                  runtime,
                  threadId: input.targetThreadId,
                  providerThreadKey: providerThreadLoadKey({
                    providerThread,
                    ...(input.modelSelection === undefined
                      ? {}
                      : { modelSelection: input.modelSelection }),
                    ...(input.runtimePolicy === undefined
                      ? {}
                      : { runtimePolicy: input.runtimePolicy }),
                  }),
                }),
              ),
            ),
          // The program loads the thread for this, or goes on with a copy of it.
          rollbackThread: (input) =>
            input.providerThread.appThreadId === null ||
            !runtime.providerSession.capabilities.sessions.supportsMultipleProviderThreadsPerSession
              ? withOwnTools(runtime.rollbackThread(input))
              : loading(
                  input.providerThread.appThreadId,
                  input.providerThread,
                  withOwnTools(runtime.rollbackThread(input)),
                  (snapshot) => snapshot.providerThread,
                ),
          startTurn: (input, start = runtime.startTurn) =>
            (runtime.cancelKeepWarm ?? Effect.void).pipe(
              Effect.andThen(
                observeActivity(
                  providerSessionId,
                  ensureThreadAttached({
                    providerSessionId,
                    threadId: input.threadId,
                    providerInstanceId: runtime.instanceId,
                    providerThread: input.providerThread,
                  }),
                ).pipe(
                  // A start that fails or is stopped may never emit turn.terminal,
                  // so it clears its own turn or the session never goes idle. If
                  // the adapter emits the terminal anyway, clearing the same turn
                  // again changes nothing, so another thread's turn on a shared
                  // session stays busy either way.
                  Effect.andThen(
                    Effect.acquireUseRelease(
                      observeActivity(
                        providerSessionId,
                        markBusy(
                          providerSessionId,
                          busyTurnKey(input.providerThread.id, input.runOrdinal),
                        ),
                      ),
                      () =>
                        Ref.get(sessions).pipe(
                          Effect.flatMap((current) => {
                            const live = current.get(sessionKey(providerSessionId));
                            // A program can end between its open and this start. Whatever began
                            // on it now would run unseen, with nobody left to end it.
                            if (live?.runtime !== runtime)
                              return Effect.fail(
                                new ProviderAdapter.ProviderAdapterTurnStartError({
                                  driver: runtime.driver,
                                  threadId: input.threadId,
                                  providerThreadId: input.providerThread.id,
                                  runId: input.runId,
                                  refusedBeforePrompt: true,
                                  cause:
                                    "The agent program ended just before it got this message. Send it again.",
                                }),
                              );
                            live.openedAtByThread.delete(input.threadId);
                            return withOwnTools(start(input));
                          }),
                          turnMetrics("send", input.modelSelection.model),
                        ),
                      (_, exit) =>
                        Exit.isFailure(exit)
                          ? observeActivity(
                              providerSessionId,
                              markIdle(
                                providerSessionId,
                                input.providerThread.id,
                                input.runOrdinal,
                              ),
                            )
                          : Effect.void,
                    ),
                  ),
                ),
              ),
            ),
          steerTurn: (input) =>
            observeActivity(providerSessionId, touchActivity(providerSessionId)).pipe(
              Effect.andThen(runtime.steerTurn(input).pipe(turnMetrics("steer"))),
            ),
          interruptTurn: (input) =>
            observeActivity(providerSessionId, touchActivity(providerSessionId)).pipe(
              Effect.andThen(runtime.interruptTurn(input).pipe(turnMetrics("interrupt"))),
            ),
          respondToRuntimeRequest: (input) =>
            observeActivity(providerSessionId, touchActivity(providerSessionId)).pipe(
              Effect.andThen(
                runtime
                  .respondToRuntimeRequest(input)
                  .pipe(turnMetrics("runtime-request-response")),
              ),
            ),
        } satisfies Omit<ProviderAdapter.ProviderAdapterV2SessionRuntime, "startTurn"> & {
          readonly startTurn: (
            input: ProviderAdapter.ProviderAdapterV2TurnInput,
            start?: ProviderAdapter.ProviderAdapterV2SessionRuntime["startTurn"],
          ) => Effect.Effect<void, ProviderAdapter.ProviderAdapterV2Error>;
        };
        const { compactThread, openIdleThread } = runtime;
        return {
          ...exposed,
          ...(openIdleThread && { openIdleThread: (input) => withOwnTools(openIdleThread(input)) }),
          // A compaction is a turn too: it holds its program until it ends.
          ...(compactThread && {
            compactThread: (input) => exposed.startTurn(input, compactThread),
          }),
        };
      };

      const persistProviderSessionUpdate = (
        entry: LiveSessionEntry,
        event: Extract<
          ProviderAdapter.ProviderAdapterV2Event,
          { readonly type: "provider_session.updated" }
        >,
      ) =>
        Effect.gen(function* () {
          const current = (yield* Ref.get(sessions)).get(
            sessionKey(entry.runtime.providerSessionId),
          );
          if (current?.runtime !== entry.runtime) {
            return;
          }
          yield* writeProviderSessionEvents({
            runtime: entry.runtime,
            threadIds: current.attachedThreadIds,
            type: "provider-session.updated",
            payload: event.providerSession,
          });
        }).pipe(
          Effect.provideService(ProviderStorageRetry, "bounded"),
          Effect.catchCause((cause) =>
            Effect.logWarning("orchestration-v2.driver-session.status-persist-failed", {
              providerSessionId: entry.runtime.providerSessionId,
              cause,
            }),
          ),
        );

      // Fails a turn whose provider announced a retry and then went silent for a whole window.
      const makeRetryStallWatch = (entry: LiveSessionEntry) => {
        const runningRetries = new Map<ProviderTurnId, ProviderRetryItem>();
        const stalledRetries = new Map<ProviderTurnId, ProviderRetryItem>();
        const stallTimers = new Map<ProviderTurnId, Fiber.Fiber<void>>();
        // Claude and Pi keep the retry row running while a recovered reply streams, so any
        // event on the retry's thread counts as the provider being alive.
        const activeSinceCheck = new Set<ProviderTurnId>();
        const noteThreadActivity = (event: ProviderAdapter.ProviderAdapterV2Event) => {
          if (runningRetries.size === 0) return;
          const threadId =
            event.type === "turn_item.updated"
              ? event.turnItem.threadId
              : event.type === "message.updated"
                ? event.message.threadId
                : event.type === "node.updated"
                  ? event.node.threadId
                  : event.type === "plan.updated"
                    ? event.plan.threadId
                    : undefined;
          if (threadId === undefined) return;
          for (const item of runningRetries.values()) {
            if (item.threadId === threadId) activeSinceCheck.add(item.providerTurnId);
          }
        };
        // Stops the stalled turn; its interrupted terminal is then reported as the retry's failure.
        const stopStalledRetry = Effect.fn("ProviderSessionManager.stopStalledRetry")(
          function* (item: ProviderRetryItem) {
            if (runningRetries.get(item.providerTurnId) !== item) return;
            // The terminal this stop causes must not interrupt the stop itself.
            stallTimers.delete(item.providerTurnId);
            const current = (yield* Ref.get(sessions)).get(
              sessionKey(entry.runtime.providerSessionId),
            );
            if (current?.runtime !== entry.runtime) return;
            const { providerThread } = yield* projectionStore.getProviderControlContext(
              item.threadId,
              { providerThreadId: item.providerThreadId, providerTurnId: item.providerTurnId },
            );
            if (providerThread === undefined || runningRetries.get(item.providerTurnId) !== item)
              return;
            stalledRetries.set(item.providerTurnId, item);
            yield* entry.exposedRuntime.interruptTurn({
              providerThread,
              providerTurnId: item.providerTurnId,
            });
          },
          (effect, item) =>
            effect.pipe(
              Effect.catchCause((cause) =>
                Effect.sync(() => stalledRetries.delete(item.providerTurnId)).pipe(
                  Effect.andThen(
                    Effect.logWarning("orchestration-v2.provider-retry-stall-stop-failed", {
                      providerSessionId: entry.runtime.providerSessionId,
                      cause,
                    }),
                  ),
                ),
              ),
            ),
        );
        const stopStallTimer = (providerTurnId: ProviderTurnId) => {
          const fiber = stallTimers.get(providerTurnId);
          stallTimers.delete(providerTurnId);
          activeSinceCheck.delete(providerTurnId);
          return fiber === undefined ? Effect.void : Fiber.interrupt(fiber);
        };
        const track = (
          event: ProviderAdapter.ProviderAdapterV2Event,
        ): {
          readonly event: ProviderAdapter.ProviderAdapterV2Event;
          readonly armed?: ProviderRetryItem;
          readonly settled?: ProviderTurnId;
        } => {
          noteThreadActivity(event);
          if (event.type === "turn_item.updated") {
            const item = event.turnItem;
            if (
              item.type !== "error" ||
              item.retry === undefined ||
              item.providerTurnId === null ||
              item.providerThreadId === null
            )
              return { event };
            const retryItem = {
              ...item,
              providerTurnId: item.providerTurnId,
              providerThreadId: item.providerThreadId,
              retry: item.retry,
            };
            if (item.status === "running") {
              runningRetries.set(retryItem.providerTurnId, retryItem);
              return { event, armed: retryItem };
            }
            // A stall marker is set only once the stop is sent, so only the terminal clears it.
            runningRetries.delete(retryItem.providerTurnId);
            return { event, settled: retryItem.providerTurnId };
          }
          if (event.type === "provider_turn.updated") {
            if (event.providerTurn.status === "running") return { event };
            runningRetries.delete(event.providerTurn.id);
            const settled = event.providerTurn.id;
            return stalledRetries.has(settled) &&
              (event.providerTurn.status === "interrupted" ||
                event.providerTurn.status === "cancelled")
              ? {
                  event: { ...event, providerTurn: { ...event.providerTurn, status: "failed" } },
                  settled,
                }
              : { event, settled };
          }
          if (event.type !== "turn.terminal") return { event };
          runningRetries.delete(event.providerTurnId);
          const stalled = stalledRetries.get(event.providerTurnId);
          stalledRetries.delete(event.providerTurnId);
          const settled = event.providerTurnId;
          if (
            stalled === undefined ||
            (event.status !== "interrupted" && event.status !== "cancelled")
          )
            return { event, settled };
          return {
            settled,
            event: {
              type: "turn.terminal",
              driver: event.driver,
              providerThreadId: event.providerThreadId,
              providerTurnId: event.providerTurnId,
              runOrdinal: event.runOrdinal,
              failureItemOrdinal: stalled.ordinal,
              status: "failed",
              failure: { ...stalled.failure, retryable: false },
              retry: stalled.retry,
              ...(stalled.startedAt === null ? {} : { retryStartedAt: stalled.startedAt }),
              threadDisposition: event.threadDisposition,
              ...(event.retainedRuntimeRequestIds === undefined
                ? {}
                : { retainedRuntimeRequestIds: event.retainedRuntimeRequestIds }),
            },
          };
        };
        return {
          track,
          // Runs for every provider event; spans would be per-event noise. Timers are children
          // of the pump fiber, so a released session takes them down.
          update: Effect.fnUntraced(function* (tracked: ReturnType<typeof track>) {
            const item = tracked.armed;
            if (item === undefined) {
              if (tracked.settled !== undefined) yield* stopStallTimer(tracked.settled);
              return;
            }
            yield* stopStallTimer(item.providerTurnId);
            const window = Duration.sum(
              PROVIDER_RETRY_STALL_TIMEOUT,
              Duration.millis(item.retry.retryDelayMs ?? 0),
            );
            const timer = yield* Effect.gen(function* () {
              // Only a thread that stayed silent for a whole window has stalled.
              do {
                activeSinceCheck.delete(item.providerTurnId);
                yield* Effect.sleep(window);
              } while (activeSinceCheck.has(item.providerTurnId));
              yield* stopStalledRetry(item);
            }).pipe(Effect.forkChild({ startImmediately: true }));
            stallTimers.set(item.providerTurnId, timer);
          }),
        };
      };

      const startEventPump = (entry: LiveSessionEntry, sessionClosed: Deferred.Deferred<void>) => {
        let stoppedByProvider = false;
        /** Why the session failed, in the adapter's words. Its turn ended with the same ones. */
        let reportedError: string | null = null;
        const retryStalls = makeRetryStallWatch(entry);
        // A settled item carries its final output, so its live tail can go.
        const dropLiveTail = (event: ProviderAdapter.ProviderAdapterV2Event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "command_execution" &&
          !isOrchestrationV2WorkActive(event.turnItem.status)
            ? commandOutput.finish({
                threadId: event.turnItem.threadId,
                itemId: event.turnItem.id,
              })
            : Effect.void;
        // Made once per session. A generator function made per event costs more than most events
        // do: V8 also keeps it, and the event with it, until the next full garbage collection.
        const storeForThread = Effect.fnUntraced(function* (
          event: ProviderAdapter.ProviderAdapterV2Event,
          threadId: ThreadId,
        ) {
          const current = (yield* Ref.get(sessions)).get(
            sessionKey(entry.runtime.providerSessionId),
          );
          if (
            current?.runtime !== entry.runtime ||
            (event.type === "provider_thread.updated" && !current.attachedThreadIds.has(threadId))
          )
            return;
          yield* providerEventIngestor
            .ingestNormalized({
              providerSessionId: entry.runtime.providerSessionId,
              providerInstanceId: entry.runtime.instanceId,
              threadId,
              event,
            })
            .pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterEventStreamError({
                    raisedByT3: true,
                    driver: entry.runtime.driver,
                    providerSessionId: entry.runtime.providerSessionId,
                    cause,
                  }),
              ),
            );
        });
        const handle = Effect.fnUntraced(function* (
          tracked: ReturnType<typeof retryStalls.track>,
          threadId: ThreadId | undefined,
        ) {
          const event = tracked.event;
          const nowMs = yield* Clock.currentTimeMillis;
          const current = Ref.getUnsafe(sessions).get(sessionKey(entry.runtime.providerSessionId));
          // A closing program still reports. The one that took over its session, and can be
          // running the same turn again, keeps its own state.
          if (current?.runtime === entry.runtime) {
            if (event.type === "turn.terminal") {
              yield* observeActivity(
                entry.runtime.providerSessionId,
                markIdle(entry.runtime.providerSessionId, event.providerThreadId, event.runOrdinal),
              );
            } else if (!activityIsRecent(current, nowMs, true)) {
              yield* observeActivity(
                entry.runtime.providerSessionId,
                touchActivity(entry.runtime.providerSessionId, { providerActivity: true }),
              );
            }
          }
          if (tracked.armed !== undefined || tracked.settled !== undefined) {
            yield* retryStalls.update(tracked);
          }
          if (event.type === "provider_session.updated") {
            yield* persistProviderSessionUpdate(entry, event);
          }
          if (threadId === undefined) {
            publishToSubscribers(entry, event);
          } else {
            yield* storeForThread(event, threadId).pipe(entry.requestEventPermit.withPermits(1));
          }
          yield* dropLiveTail(event);
        });
        return entry.runtime.events.pipe(
          Stream.runForEach((nativeEvent) => {
            if (shutdownSignal.received) return Effect.void;
            // Live output skips run subscribers and ingestion entirely: it is
            // never persisted, and a flood of it must not queue ahead of real events.
            if (nativeEvent.type === "command_output.delta") {
              return commandOutput.append(nativeEvent);
            }
            if (nativeEvent.type === "background_work.lost") {
              return writeReleasedWorkNote({
                threadId: nativeEvent.threadId,
                providerSessionId: entry.runtime.providerSessionId,
                providerThreadId: nativeEvent.providerThreadId,
                driver: nativeEvent.driver,
                lostTasks: nativeEvent.tasks,
                lostItems: [],
              }).pipe(
                Effect.provideService(ProviderStorageRetry, "bounded"),
                Effect.mapError(
                  (cause) =>
                    new ProviderAdapter.ProviderAdapterEventStreamError({
                      driver: entry.runtime.driver,
                      providerSessionId: entry.runtime.providerSessionId,
                      raisedByT3: true,
                      cause,
                    }),
                ),
              );
            }
            const tracked = retryStalls.track(nativeEvent);
            const event = tracked.event;
            if (event.type === "provider_session.updated") {
              const { status, lastError } = event.providerSession;
              if (status === "stopped") stoppedByProvider = true;
              reportedError = status === "error" ? lastError : null;
            }
            // Requests before a run and commands after it can arrive
            // with no run subscriber to persist them.
            const threadId = sessionScopedEventThreadId(event);
            if (
              event.type === "turn.terminal" ||
              event.type === "provider_session.updated" ||
              threadId !== undefined ||
              tracked.armed !== undefined ||
              tracked.settled !== undefined
            )
              return handle(tracked, threadId);
            // Nearly every event of a busy agent only goes to its subscribers.
            return Effect.clockWith((clock) => {
              const current = Ref.getUnsafe(sessions).get(
                sessionKey(entry.runtime.providerSessionId),
              );
              if (
                current !== undefined &&
                !activityIsRecent(current, clock.currentTimeMillisUnsafe(), true)
              )
                return handle(tracked, threadId);
              publishToSubscribers(entry, event);
              return dropLiveTail(event);
            });
          }),
          // Some adapters leave their queue open. Race the whole reader so we don't
          // buffer events between a run update and a session-scoped write.
          Effect.raceFirst(Deferred.await(sessionClosed)),
          Effect.exit,
          Effect.flatMap((exit) =>
            Effect.gen(function* () {
              // A provider that exits on the shutdown signal is released by shutdown.
              if (shutdownSignal.received) return;
              const current = (yield* Ref.get(sessions)).get(
                sessionKey(entry.runtime.providerSessionId),
              );
              if (current?.runtime !== entry.runtime) {
                return;
              }
              if (stoppedByProvider && Exit.isSuccess(exit)) {
                yield* releaseEntry({
                  providerSessionId: entry.runtime.providerSessionId,
                  reason: "manual_shutdown",
                  gracefulSubscribers: true,
                }).pipe(logReleaseFailure(entry.runtime.providerSessionId));
                return;
              }
              // Subscribers read an interrupt as server shutdown, so keep it for that.
              const cause =
                Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause)
                  ? exit.cause
                  : Cause.fail(
                      new ProviderAdapter.ProviderAdapterEventStreamError({
                        raisedByT3: true,
                        driver: entry.runtime.driver,
                        providerSessionId: entry.runtime.providerSessionId,
                        cause: PROVIDER_EVENT_STREAM_ENDED,
                      }),
                    );
              yield* releaseEntry({
                providerSessionId: entry.runtime.providerSessionId,
                reason: "runtime_error",
                // lastError is saved with the session and shown in chat. The typed
                // cause stays available to subscribers without storing the stack or stderr.
                detail: reportedError ?? makeProviderFailure({ cause }).message,
                eventStreamCause: cause,
              }).pipe(logReleaseFailure(entry.runtime.providerSessionId));
            }),
          ),
          Effect.forkIn(layerScope),
        );
      };

      // Parent of every session scope. On layer close, shutdown releases the
      // live sessions first, then closes any session whose open is still in
      // flight, time-boxed so a stuck adapter cannot hold up server shutdown.
      // Both steps run in parallel. The service launcher kills the server
      // 5 s after it asks it to stop, and a busy server can hold 15 sessions.
      const sessionScopes = yield* Scope.make("parallel");
      const shutdown = Effect.gen(function* () {
        const activeSessions = [...(yield* Ref.get(sessions)).values()];
        yield* Effect.forEach(
          activeSessions,
          (entry) =>
            releaseEntry({
              providerSessionId: entry.runtime.providerSessionId,
              reason: "server_shutdown",
            }).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("orchestration-v2.driver-session.shutdown-release-failed", {
                  providerSessionId: entry.runtime.providerSessionId,
                  cause,
                }),
              ),
            ),
          { concurrency: "unbounded", discard: true },
        );
      });
      yield* Effect.addFinalizer(() =>
        shutdown.pipe(
          Effect.ensuring(closeScopeWithin(sessionScopes, { reason: "server_shutdown" })),
        ),
      );

      // A chat can have ended while the server was off, or in the moment it was killed.
      yield* Effect.gen(function* () {
        for (const { threadId } of yield* agentScope.left ?? Effect.succeed([])) {
          const thread = yield* projectionStore
            .getThread(ThreadId.make(threadId))
            .pipe(
              Effect.catchTags({ ProjectionStoreThreadNotFoundError: () => Effect.succeed(null) }),
            );
          if (
            !thread ||
            thread.deletedAt ||
            thread.archivedAt ||
            thread.settledOverride === "settled"
          )
            yield* agentScope.endLeft?.({ threadId }) ?? Effect.void;
        }
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not check what idle agents left running", { cause }),
        ),
        Effect.forkIn(layerScope),
      );

      const service = ProviderSessionManagerV2.of({
        shutdown,
        scopedAgents: Effect.gen(function* () {
          const agents = [];
          for (const { runtime, attachedThreadIds } of (yield* Ref.get(sessions)).values()) {
            const unit = yield* runtime.scopeUnit ?? Effect.succeed(undefined);
            const { driver, instanceId } = runtime;
            if (unit)
              agents.push({
                unit,
                driver,
                instanceId,
                threadIds: attachedThreadIds,
                ...(runtime.keepsShellCommands ? { keepsShellCommands: true } : {}),
              });
          }
          return agents;
        }),
        open: Effect.fnUntraced(function* (input) {
          const { instanceId } = input.modelSelection;
          const openSession = Effect.fnUntraced(
            function* (setup: SessionSetup) {
              const cwd = input.runtimePolicy.cwd;
              if (cwd !== null) {
                const workspaceIsDirectory = yield* fileSystem.stat(cwd).pipe(
                  Effect.map((stat) => stat.type === "Directory"),
                  Effect.catch((error) => Effect.succeed(error.reason._tag !== "NotFound")),
                );
                if (!workspaceIsDirectory) {
                  return yield* new ProviderWorkspaceMissingError({
                    threadId: input.threadId,
                    cwd,
                  });
                }
              }
              const key = sessionKey(input.providerSessionId);
              let existing = (yield* Ref.get(sessions)).get(key);
              if (existing?.runtime.releaseOnNetworkChange) {
                const now = yield* internetAddress;
                const last = existing.internetAddressByThread.get(input.threadId) ?? now;
                const dead =
                  now !== undefined && last !== now && !(yield* areOnNetworkCards(last, now));
                if (dead && (yield* existing.runtime.releaseOnNetworkChange)) {
                  yield* dropIdleConnection(existing, input.threadId);
                  existing = (yield* Ref.get(sessions)).get(key);
                }
                // A session that is kept waits this once, then has a new connection.
                existing?.internetAddressByThread.set(input.threadId, dead ? now : last);
              }
              if (existing?.runtime.programReplaced && (yield* existing.runtime.programReplaced)) {
                // Read again: the session can have changed during the check.
                const latest = (yield* Ref.get(sessions)).get(key);
                if (latest) yield* dropReplacedProgram(latest, input.threadId);
                existing = (yield* Ref.get(sessions)).get(key);
              }
              // The mode was picked while a turn ran or began. Background work goes on until it is
              // done in a stricter mode than the one picked, but never in a looser one.
              if (
                existing?.attachedThreadIds.has(input.threadId) &&
                existing.runtimeMode !== input.runtimePolicy.runtimeMode &&
                !existing.runtime.providerSession.capabilities.sessions
                  .supportsRuntimeModeSwitchInSession &&
                (exceededDispatchModeLimit(input.runtimePolicy, {
                  ...input.runtimePolicy,
                  runtimeMode: existing.runtimeMode,
                }) === "runtime" ||
                  (yield* canRefreshSessionTools(existing, input.threadId)))
              ) {
                yield* service.detach({
                  threadId: input.threadId,
                  providerSessionId: input.providerSessionId,
                  detail: RUNTIME_MODE_CHANGED,
                });
                existing = (yield* Ref.get(sessions)).get(key);
              }
              let access: AgentAccess | undefined;
              if (
                options.configureMcp !== false &&
                existing?.attachedThreadIds.has(input.threadId)
              ) {
                access = yield* agentAccessSettings(
                  input.threadId,
                  existing.runtime.driver,
                  input.thread,
                );
                const gate = Option.getOrUndefined(apiKeys)?.gate;
                if (
                  gate?.needsRefresh(input.threadId) ||
                  (existing.toolsFingerprintByThread.get(input.threadId) !==
                    access.tools.fingerprint &&
                    (yield* canRefreshSessionTools(existing, input.threadId)))
                ) {
                  yield* service.detach({
                    threadId: input.threadId,
                    providerSessionId: input.providerSessionId,
                    detail: "Tools changed.",
                  });
                  gate?.refreshed(input.threadId);
                  existing = (yield* Ref.get(sessions)).get(key);
                }
              }
              if (existing !== undefined) {
                const attached = existing.attachedThreadIds.has(input.threadId);
                if (!attached && !existing.supportsMultipleProviderThreads) {
                  return yield* new ProviderSessionOpenError({
                    instanceId: input.modelSelection.instanceId,
                    providerSessionId: input.providerSessionId,
                    cause: `Provider ${existing.runtime.driver} does not support attaching multiple app threads to one session.`,
                  });
                }
                // Joining a shared session is a new session for this thread.
                if (!attached) yield* agentScope.clear(input.threadId);
                yield* ensureThreadAttached({
                  providerSessionId: input.providerSessionId,
                  threadId: input.threadId,
                  providerInstanceId: existing.runtime.instanceId,
                  access,
                });
                yield* touchActivity(input.providerSessionId);
                // The checks above wait, and an idle session can end meanwhile. Its program is
                // gone then, so this thread gets a new one below.
                if ((yield* Ref.get(sessions)).get(key)?.runtime === existing.runtime) {
                  existing.openedAtByThread.set(input.threadId, yield* Clock.currentTimeMillis);
                  return existing.exposedRuntime;
                }
              }

              // Each release registers its own snapshot as it leaves the live map. Wait
              // together, before allocating credentials or starting a replacement process.
              const pending = [...releasing].flatMap(([{ runtime }, { roster }]) =>
                runtime.providerSessionId === input.providerSessionId &&
                !Deferred.isDoneUnsafe(roster)
                  ? [roster]
                  : [],
              );
              if (pending.length)
                yield* Effect.forEach(pending, awaitRoster, {
                  concurrency: "unbounded",
                  discard: true,
                });

              const adapter = yield* registry.get(input.modelSelection.instanceId).pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderSessionOpenError({
                      instanceId: input.modelSelection.instanceId,
                      providerSessionId: input.providerSessionId,
                      cause,
                    }),
                ),
              );
              const prepared = yield* prepareMcpSession(
                input.providerSessionId,
                adapter.driver,
                setup,
                { access },
              );
              const mcpCredentialId = prepared.mcpCredentialId;
              // Any way out before the session is ready, including a Stop that
              // interrupts a slow handshake, stops the provider process this open
              // started. Once the entry is recorded that is a release: it has no
              // event pump or idle timer yet, so nothing else would ever end it.
              // Before, its credential goes first, and the close is time-boxed:
              // this runs under the session's open lock, so an adapter finalizer
              // that never finishes must not hold the interrupter, the lock, or
              // later opens.
              let progress: "starting" | "recorded" | "ready" = "starting";
              const sessionScope = yield* Effect.acquireRelease(
                Scope.fork(sessionScopes),
                (started, exit) => {
                  if (progress === "ready") return Effect.void;
                  if (progress === "recorded") {
                    return releaseEntry(
                      Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause)
                        ? {
                            providerSessionId: input.providerSessionId,
                            reason: "runtime_error",
                            detail: "Failed to persist the provider-session attachment.",
                          }
                        : {
                            providerSessionId: input.providerSessionId,
                            reason: "manual_shutdown",
                            detail: "The provider session start was interrupted.",
                          },
                    ).pipe(logReleaseFailure(input.providerSessionId));
                  }
                  return dropSetupCredential(setup).pipe(
                    Effect.ensuring(
                      closeScopeWithin(started, {
                        providerSessionId: input.providerSessionId,
                        reason: "open_failed",
                      }),
                    ),
                  );
                },
              );
              const clearHandles = Option.getOrUndefined(apiKeys)?.gate?.beginSession(
                input.threadId,
                input.modelSelection.instanceId,
              );
              if (clearHandles) yield* Scope.addFinalizer(sessionScope, Effect.sync(clearHandles));
              // Scoped finalizers run in reverse. Give the adapter a chance to emit shutdown events first.
              const sessionClosed = yield* Deferred.make<void>();
              yield* Scope.addFinalizer(sessionScope, Deferred.done(sessionClosed, Exit.void));
              const runtime = yield* adapter
                .openSession({
                  threadId: input.threadId,
                  keepWarm,
                  ...(Option.isNone(claudeTimers) ? {} : { timers: claudeTimers.value.session }),
                  backgroundCompaction: backgroundCompactionEnabled,
                  ...(input.isSubagent ? { isSubagent: true } : {}),
                  providerSessionId: input.providerSessionId,
                  modelSelection: input.modelSelection,
                  runtimePolicy: input.runtimePolicy,
                  ...(input.resumeFromSession === undefined
                    ? {}
                    : { resumeFromSession: input.resumeFromSession }),
                  ...(input.initialNativeThreadId === undefined
                    ? {}
                    : { initialNativeThreadId: input.initialNativeThreadId }),
                  ...(input.initialProviderItemIdentityVersion === undefined
                    ? {}
                    : {
                        initialProviderItemIdentityVersion:
                          input.initialProviderItemIdentityVersion,
                      }),
                })
                .pipe(
                  // The previous session's agent scope must not explain this
                  // session's failures, even when this provider runs without one.
                  (start) => Effect.andThen(agentScope.clear(input.threadId), start),
                  withOwnMcpSession(input.providerSessionId, {
                    threadId: input.threadId,
                    mcpCredentialId,
                  }),
                  Effect.provideService(Scope.Scope, sessionScope),
                  Effect.mapError(
                    (cause) =>
                      new ProviderSessionOpenError({
                        instanceId: input.modelSelection.instanceId,
                        providerSessionId: input.providerSessionId,
                        cause,
                      }),
                  ),
                  withMetrics({
                    counter: providerSessionsTotal,
                    attributes: { provider: adapter.driver, operation: "open" },
                  }),
                );
              if (runtime.scopeUnit && agentScope.trackSession) {
                yield* agentScope
                  .trackSession(input.threadId, runtime.instanceId)
                  .pipe(Effect.provideService(Scope.Scope, sessionScope));
              }
              const eventSubscribers = yield* Ref.make<ReadonlyMap<number, SessionSubscriber>>(
                new Map(),
              );
              const exposedRuntime = decorateRuntime(runtime, eventSubscribers);
              const now = yield* Clock.currentTimeMillis;
              const entry: LiveSessionEntry = {
                attachedThreadIds: new Set([input.threadId]),
                loadedProviderThreadKeyByThread: new Map(),
                toolsFingerprintByThread:
                  prepared.fingerprint === undefined
                    ? new Map()
                    : new Map([[input.threadId, prepared.fingerprint]]),
                mcpCredentialIdByThread:
                  mcpCredentialId === undefined
                    ? new Map()
                    : new Map([[input.threadId, mcpCredentialId]]),
                supportsMultipleProviderThreads:
                  runtime.providerSession.capabilities.sessions
                    .supportsMultipleProviderThreadsPerSession,
                runtime,
                exposedRuntime,
                eventSubscribers,
                requestEventPermit: yield* Semaphore.make(1),
                scope: sessionScope,
                closed: yield* Deferred.make<void>(),
                openGeneration: Symbol(),
                idleGeneration: 0,
                busyTurns: new Set(),
                lastActivityAtMs: now,
                turnBeganAt: now,
                lastProviderActivityAtMs: now,
                warnedAboutCommands: false,
                idleFiber: null,
                pinnedSinceMs: null,
                chats: new Map(),
                internetAddressByThread: new Map(),
                openedAtByThread: new Map([[input.threadId, now]]),
                runtimeMode: input.runtimePolicy.runtimeMode,
              };
              yield* Ref.update(sessions, (current) => {
                latestOpen.set(key, entry.openGeneration);
                progress = "recorded";
                // The entry now holds the credential via its recorded id.
                setup.mcpCredentialId = undefined;
                return new Map(current).set(key, entry);
              }).pipe(
                // Whoever waits for this goes on at once, and looks for the entry.
                Effect.andThen(Deferred.done(setup.over, Exit.void)),
                Effect.uninterruptible,
              );
              // A turn of the thread's other session can have run meanwhile.
              if (mcpCredentialId !== undefined) {
                yield* useMcpSession(input.threadId, mcpCredentialId);
              }
              yield* writeAttachment(runtime, input.threadId);
              yield* startEventPump(entry, sessionClosed);
              yield* scheduleIdleRelease(input.providerSessionId);
              yield* useChat(input);
              progress = "ready";
              if (runtime.releaseOnNetworkChange) {
                entry.internetAddressByThread.set(input.threadId, yield* internetAddress);
              }
              return exposedRuntime;
            },
            Effect.scoped,
            (opening) => sessionOpen.withLock(input.providerSessionId, opening),
          );
          return yield* whileSetUp(
            { threadId: input.threadId, instanceId },
            openSession,
            Effect.suspend(
              () =>
                new ProviderSessionOpenError({
                  instanceId,
                  providerSessionId: input.providerSessionId,
                  cause: "The chat or its account was closed while the session started.",
                }),
            ),
          );
        }),
        holdThread: ({ threadId, providerSessionId }) =>
          Effect.gen(function* () {
            yield* Effect.acquireRelease(
              Effect.sync(() => {
                const hold = { threadId };
                threadHolds.add(hold);
                return hold;
              }),
              (hold) => Effect.sync(() => threadHolds.delete(hold)),
            );
            if (providerSessionId === null) return;
            const entry = (yield* Ref.get(sessions)).get(sessionKey(providerSessionId));
            if (entry?.attachedThreadIds.has(threadId) !== true) return;
            yield* observeActivity(
              providerSessionId,
              ensureThreadAttached({
                providerSessionId,
                threadId,
                providerInstanceId: entry.runtime.instanceId,
              }),
            );
          }),
        isLive: (providerSessionId) =>
          Ref.get(sessions).pipe(
            Effect.map((current) => current.has(sessionKey(providerSessionId))),
          ),
        get: (providerSessionId) =>
          Effect.gen(function* () {
            const entry = (yield* Ref.get(sessions)).get(sessionKey(providerSessionId));
            if (entry === undefined) {
              return Option.none<ProviderAdapter.ProviderAdapterV2SessionRuntime>();
            }
            // A lookup must not postpone an already armed check of silent jobs.
            if (entry.pinnedSinceMs === null || !entry.runtime.backgroundTasksEndWithProcess)
              yield* touchActivity(providerSessionId);
            return Option.some(entry.exposedRuntime);
          }).pipe(
            Effect.mapError(
              (cause) =>
                new ProviderSessionLookupError({
                  providerSessionId,
                  cause,
                }),
            ),
          ),
        close: (providerSessionId) =>
          releaseFully({ providerSessionId, reason: "manual_shutdown" }).pipe(
            Effect.mapError(
              (cause) =>
                new ProviderSessionCloseError({
                  providerSessionId,
                  cause,
                }),
            ),
          ),
        closeInstance: (instanceId) =>
          Effect.gen(function* () {
            // Looks again until nothing is left: what was told to end can have come on record
            // before it did, and another chat can have begun to start meanwhile.
            while (true) {
              const setups = [...sessionSetups].filter((setup) => setup.instanceId === instanceId);
              const setupsOver = endSetups(setups);
              const live = [...Ref.getUnsafe(sessions).values()].filter(
                ({ runtime }) => runtime.instanceId === instanceId,
              );
              const closing = [...releasing.keys()].filter(
                ({ runtime, closed }) =>
                  runtime.instanceId === instanceId && !Deferred.isDoneUnsafe(closed),
              );
              if (
                live.length + closing.length === 0 &&
                setups.every(({ over }) => Deferred.isDoneUnsafe(over))
              )
                return;
              yield* Effect.forEach(live, ({ runtime }) =>
                startRelease({
                  providerSessionId: runtime.providerSessionId,
                  reason: "manual_shutdown",
                  detail: "Provider sign-in changed.",
                }),
              );
              // Not for their saves, which can wait for storage.
              const exits = yield* Effect.forEach(
                [...live, ...closing],
                ({ closed }) => Effect.exit(Deferred.await(closed)),
                { concurrency: "unbounded" },
              );
              yield* setupsOver;
              yield* Exit.asVoidAll(exits);
            }
          }).pipe(
            Effect.timeout(PROGRAMS_GONE_TIMEOUT_MS),
            Effect.mapError(
              (cause) =>
                new ProviderSessionCloseError({
                  providerSessionId: ProviderSessionId.make(
                    `provider-session:provider-instance:${instanceId}`,
                  ),
                  cause,
                }),
            ),
          ),
        closeIdleInstance: (instanceId) =>
          Effect.gen(function* () {
            const active = [...(yield* Ref.get(sessions)).values()].filter(
              (entry) => entry.runtime.instanceId === instanceId && entry.busyTurns.size === 0,
            );
            const outcomes = yield* Effect.forEach(
              active,
              (entry) =>
                Effect.gen(function* () {
                  // A background command or native subagent outlives its turn; one shared
                  // process (Codex) can hold it for another chat.
                  const pending =
                    entry.runtime.hasPendingBackgroundWork === undefined
                      ? false
                      : yield* entry.runtime.hasPendingBackgroundWork.pipe(
                          Effect.catchCause(() => Effect.succeed(true)),
                        );
                  if (pending) return;
                  yield* releaseEntry({
                    providerSessionId: entry.runtime.providerSessionId,
                    reason: "manual_shutdown",
                    detail: `Provider instance ${instanceId} changed its credentials.`,
                    // The check above yields: a turn started since keeps its session.
                    onlyIfIdleGeneration: entry.idleGeneration,
                  });
                }).pipe(Effect.exit),
              { concurrency: "unbounded" },
            );
            const failure = outcomes.find(Exit.isFailure);
            if (failure !== undefined && Exit.isFailure(failure)) {
              return yield* Effect.failCause(failure.cause);
            }
          }).pipe(
            Effect.mapError(
              (cause) =>
                new ProviderSessionCloseError({
                  providerSessionId: ProviderSessionId.make(
                    `provider-session:provider-instance:${instanceId}`,
                  ),
                  cause,
                }),
            ),
          ),
        refreshIfIdle: (input) =>
          sessionOpen.withLock(
            input.providerSessionId,
            Effect.gen(function* () {
              const entry = (yield* Ref.get(sessions)).get(sessionKey(input.providerSessionId));
              if (entry === undefined || !entry.attachedThreadIds.has(input.threadId)) return true;
              if (
                entry.supportsMultipleProviderThreads ||
                entry.attachedThreadIds.size > 1 ||
                !(yield* canRefreshSessionTools(entry, input.threadId))
              )
                return false;
              yield* service.detach({
                providerSessionId: input.providerSessionId,
                threadId: input.threadId,
                detail: input.detail,
              });
              return !(yield* Ref.get(sessions)).has(sessionKey(input.providerSessionId));
            }),
          ),
        holdForTurnStart: ({ providerSessionId, providerThreadId, runOrdinal }, start) => {
          // startTurn marks the same run busy until its terminal event. Finishing
          // preparation must not clear that later hold.
          const key = busyTurnKey(providerThreadId, runOrdinal) + ":preparing";
          return Effect.acquireUseRelease(
            markBusy(providerSessionId, key).pipe(
              Effect.as(true),
              Effect.orElseSucceed(() => false),
            ),
            () => start,
            (marked) =>
              marked
                ? markIdle(providerSessionId, providerThreadId, runOrdinal, key).pipe(Effect.ignore)
                : Effect.void,
          );
        },
        release: releaseFully,
        releaseConfirmed: (providerSessionId, threadId) =>
          sessionOpen
            .withLock(
              providerSessionId,
              Effect.gen(function* () {
                const projection =
                  threadId === undefined
                    ? undefined
                    : yield* projectionStore.getThreadRecords(threadId, ["providerThreads"]);
                const current = (yield* Ref.get(sessions)).get(sessionKey(providerSessionId));
                if (threadId !== undefined && current !== undefined) {
                  for (const attachedId of current.attachedThreadIds) {
                    if (attachedId === threadId) continue;
                    const other = yield* projectionStore.getThreadRecords(attachedId, [
                      "providerThreads",
                      "runs",
                    ]);
                    if (
                      other.runs.some((run) =>
                        ["preparing", "starting", "running", "waiting"].includes(run.status),
                      ) ||
                      other.providerThreads.some((p) => (p.pendingBackgroundTasks?.length ?? 0) > 0)
                    ) {
                      return yield* new ProviderSessionReleaseError({
                        providerSessionId,
                        reason: "manual_shutdown",
                      });
                    }
                  }
                }
                yield* releaseEntry({
                  providerSessionId,
                  reason: "manual_shutdown",
                  confirmed: true,
                  ...(projection === undefined
                    ? {}
                    : {
                        onlyProviderThreadIds: new Set(projection.providerThreads.map((p) => p.id)),
                      }),
                });
                // Idle release permits a replacement to open before its old
                // scope closes. Confirm every predecessor, not only the latest.
                for (const { runtime, scope } of releasing.keys()) {
                  if (runtime.providerSessionId !== providerSessionId) continue;
                  const closed = yield* closeScopeWithin(
                    scope,
                    { providerSessionId, reason: "terminal_handoff" },
                    10_000,
                  );
                  if (Option.isNone(closed)) {
                    return yield* new ProviderSessionReleaseError({
                      providerSessionId,
                      reason: "manual_shutdown",
                    });
                  }
                }
              }),
            )
            .pipe(
              Effect.timeout("10 seconds"),
              Effect.mapError(
                (cause) =>
                  new ProviderSessionReleaseError({
                    providerSessionId,
                    reason: "manual_shutdown",
                    cause,
                  }),
              ),
            ),
        detach: (input) =>
          Effect.gen(function* () {
            // A chat that is archived or deleted loses its tools at once, not when its turn ends.
            if (input.revokeMcpCredential === true) {
              const setupsOver = endSetups(
                [...sessionSetups].filter(({ threadId }) => threadId === input.threadId),
              );
              yield* clearMcpSession(input.threadId);
              yield* setupsOver.pipe(Effect.timeoutOption(PROGRAMS_GONE_TIMEOUT_MS));
            }
            const key = sessionKey(input.providerSessionId);
            const currentEntry = (yield* Ref.get(sessions)).get(key);
            let detachedProviderThreads: ReadonlyArray<OrchestrationV2ProviderThread> = [];
            if (currentEntry?.supportsMultipleProviderThreads === true) {
              // Account switches can rebind the persisted row before this detach
              // runs. Keep the native identity held by the source runtime.
              const providerThreads = new Map(
                [...(currentEntry.chats.get(input.threadId)?.loaded.values() ?? [])].map(
                  (thread) => [thread.id, thread],
                ),
              );
              const projection = yield* Effect.option(
                projectionStore.getThreadRecords(
                  input.threadId,
                  ["providerThreads", "providerTurns"],
                  { runningProviderTurnsOnly: true },
                ),
              );
              if (Option.isSome(projection)) {
                for (const thread of projection.value.providerThreads) {
                  if (
                    thread.providerSessionId === input.providerSessionId &&
                    !providerThreads.has(thread.id)
                  ) {
                    providerThreads.set(thread.id, thread);
                  }
                }
                const deleted = projection.value.thread.deletedAt !== null;
                const activeTurns = projection.value.providerTurns.filter(
                  (turn) => turn.status === "running" && providerThreads.has(turn.providerThreadId),
                );
                if (deleted) {
                  // A deletion records its running turn as cancelled, and a finished turn can
                  // leave commands running. This process outlives the thread, so stop both.
                  const { providerTurns } = yield* projectionStore
                    .getThreadRecords(input.threadId, ["providerTurns"])
                    .pipe(Effect.orElseSucceed(() => projection.value));
                  const latestTurns = new Map(
                    providerTurns
                      .toSorted((left, right) => left.ordinal - right.ordinal)
                      .map((turn) => [turn.providerThreadId, turn] as const),
                  );
                  const runtime = currentEntry.exposedRuntime;
                  for (const providerThread of providerThreads.values()) {
                    const turn = latestTurns.get(providerThread.id);
                    if (
                      turn === undefined ||
                      turn.status === "running" ||
                      providerThread.appThreadId !== input.threadId
                    ) {
                      continue;
                    }
                    if (
                      turn.status === "cancelled" ||
                      (yield* (
                        runtime.hasPendingBackgroundWorkForThread?.(providerThread) ??
                          runtime.hasPendingBackgroundWork ??
                          Effect.succeed(false)
                      ))
                    ) {
                      activeTurns.push(turn);
                    }
                  }
                }
                yield* Effect.forEach(
                  activeTurns,
                  (turn) =>
                    currentEntry.exposedRuntime
                      .interruptTurn({
                        providerThread: providerThreads.get(turn.providerThreadId)!,
                        providerTurnId: turn.id,
                        ...(deleted ? { requestRuntimeRestart: true } : {}),
                      })
                      .pipe(
                        Effect.catchCause((cause) =>
                          Effect.logWarning(
                            "orchestration-v2.driver-session.detach-interrupt-failed",
                            {
                              providerSessionId: input.providerSessionId,
                              threadId: input.threadId,
                              providerTurnId: turn.id,
                              cause,
                            },
                          ),
                        ),
                      ),
                  { concurrency: 1, discard: true },
                );
              }
              detachedProviderThreads = [...providerThreads.values()];
            }
            let leftRuntime: ProviderAdapter.ProviderAdapterV2SessionRuntime | undefined;
            let releasing: Effect.Success<ReturnType<typeof startRelease>> | undefined;
            const detachResult = yield* Ref.modify(sessions, (current) => {
              const entry = current.get(key);
              if (entry === undefined || !entry.attachedThreadIds.has(input.threadId)) {
                return [Option.none<LiveSessionEntry>(), current] as const;
              }
              const attachedThreadIds = new Set(entry.attachedThreadIds);
              attachedThreadIds.delete(input.threadId);
              entry.internetAddressByThread.delete(input.threadId);
              entry.openedAtByThread.delete(input.threadId);
              const loadedProviderThreadKeyByThread = new Map(
                entry.loadedProviderThreadKeyByThread,
              );
              loadedProviderThreadKeyByThread.delete(input.threadId);
              // For a plain (workspace-change) detach, the credential id stays
              // recorded: the thread may re-attach and reuse it, and
              // releaseEntry revokes it when the provider process finally goes
              // away. A terminal detach (archive/delete) revoked it above.
              const mcpCredentialIdByThread =
                input.revokeMcpCredential === true
                  ? (() => {
                      const pruned = new Map(entry.mcpCredentialIdByThread);
                      pruned.delete(input.threadId);
                      return pruned;
                    })()
                  : entry.mcpCredentialIdByThread;
              const toolsFingerprintByThread = new Map(entry.toolsFingerprintByThread);
              toolsFingerprintByThread.delete(input.threadId);
              const updatedEntry = {
                ...entry,
                toolsFingerprintByThread,
                attachedThreadIds,
                loadedProviderThreadKeyByThread,
                mcpCredentialIdByThread,
              };
              const updated = new Map(current);
              updated.set(key, updatedEntry);
              return [Option.some(updatedEntry), updated] as const;
            }).pipe(
              // Plain detaches do not revoke here: a detached thread's
              // provider process may still be alive (shared multi-thread codex
              // session across a workspace handoff) and holds its MCP client's
              // credential for the thread it will re-attach with. Credentials
              // are revoked once the process unloaded the thread below, or when
              // the session entry is released (process gone).
              // Terminal detaches (thread archived or deleted) did that above, for a
              // thread that never comes back.
              // For when the unload below has to wait, or is not reached.
              Effect.tap((result) => {
                // One that left before can still have something loaded, which ends with it.
                if (Option.isSome(result)) leftRuntime = result.value.runtime;
                else if (input.revokeMcpCredential === true) leftRuntime = currentEntry?.runtime;
                return leftRuntime === undefined
                  ? Effect.void
                  : Effect.forEach(
                      [undefined, ...detachedProviderThreads],
                      (providerThread) => useChat(input, providerThread),
                      { discard: true },
                    );
              }),
              // A session without its only thread takes no other one, so it ends with this.
              Effect.tap((result) =>
                Option.isSome(result) &&
                result.value.attachedThreadIds.size === 0 &&
                !result.value.supportsMultipleProviderThreads
                  ? startRelease({
                      providerSessionId: input.providerSessionId,
                      reason: "manual_shutdown",
                      ...(input.detail === undefined ? {} : { detail: input.detail }),
                      detachedThreadId: input.threadId,
                    }).pipe(Effect.map((release) => void (releasing = release)))
                  : Effect.void,
              ),
              // Stopped in between, nobody would know of a credential just taken off the record.
              Effect.uninterruptible,
            );
            if (releasing !== undefined) return yield* Fiber.join(releasing);
            const runtime = leftRuntime;
            if (runtime === undefined) return;
            // The shared runtime stays up for other threads, so unload this
            // thread's native state rather than leaving it (and its MCP
            // servers) resident until the whole runtime is released.
            // Serialized with re-attachment: a thread whose next turn
            // attaches first stays loaded, and one that attaches during the
            // unload waits for it, so its resume reloads the native thread.
            yield* threadAttachment.withLock(
              threadAttachmentKey(input),
              Effect.gen(function* () {
                const entry = (yield* Ref.get(sessions)).get(key);
                if (
                  entry?.runtime !== runtime ||
                  !entry.supportsMultipleProviderThreads ||
                  entry.exposedRuntime.unloadThread === undefined ||
                  entry.attachedThreadIds.has(input.threadId)
                ) {
                  return;
                }
                yield* unloadChat(entry, input.threadId, true);
              }),
            );
            if (Option.isSome(detachResult)) yield* scheduleIdleRelease(input.providerSessionId);
          }).pipe(
            Effect.catchCause((cause) =>
              Effect.fail(
                new ProviderSessionReleaseError({
                  providerSessionId: input.providerSessionId,
                  reason: "manual_shutdown",
                  cause,
                }),
              ),
            ),
          ),
      } satisfies ProviderSessionManagerV2Shape);

      // A restart ends every Claude process. Chats whose cache is still warm get their next
      // ping through a session opened idle, the way their next turn would open it.
      if (Option.isSome(sqlClient) && Option.isSome(runtimePolicies) && Option.isSome(config)) {
        const usageLogFile = `${config.value.stateDir}/claude-keep-warm/usage.jsonl`;
        yield* forkParked(
          Effect.gen(function* () {
            const restore = yield* readClaudeKeepWarmRestore({
              sql: sqlClient.value,
              fileSystem,
              usageLogFile,
              now: yield* Clock.currentTimeMillis,
            });
            const wake = Effect.fnUntraced(function* (threadId: ThreadId) {
              const target = restore.targets.get(threadId);
              if (target === undefined) return "removed";
              const records = yield* projectionStore
                .getThreadRecords(threadId, ["providerThreads", "providerSessions"])
                .pipe(NodeSqliteClient.readOnly);
              const providerThread = records.providerThreads.find(
                (candidate) => candidate.id === target.providerThreadId,
              );
              const nativeThreadId = providerThread?.nativeThreadRef?.nativeId;
              if (
                providerThread === undefined ||
                providerThread.providerSessionId === null ||
                nativeThreadId == null
              )
                return "no_live_query";
              // The cache belongs to the last turn's account and model; a changed chat
              // would not read it.
              if (
                providerThread.providerInstanceId !== target.modelSelection.instanceId ||
                !modelSelectionsEqual(records.thread.modelSelection, target.modelSelection)
              )
                return "selection_changed";
              const runtimePolicy = yield* runtimePolicies.value.resolve({
                thread: records.thread,
                modelSelection: target.modelSelection,
              });
              const resumeFromSession = records.providerSessions.find(
                (candidate) => candidate.id === providerThread.providerSessionId,
              );
              const session = yield* service.open({
                threadId,
                providerSessionId: providerThread.providerSessionId,
                modelSelection: target.modelSelection,
                runtimePolicy,
                ...(resumeFromSession === undefined ? {} : { resumeFromSession }),
                initialNativeThreadId: nativeThreadId,
                ...(providerThread.nativeMetadata?.itemIdentityVersion === undefined
                  ? {}
                  : {
                      initialProviderItemIdentityVersion:
                        providerThread.nativeMetadata.itemIdentityVersion,
                    }),
              });
              if (session.openIdleThread === undefined) return "no_live_query";
              const loaded = yield* session.resumeThread({
                providerThread,
                threadId,
                modelSelection: target.modelSelection,
                runtimePolicy,
              });
              yield* session.openIdleThread({
                appThread: records.thread,
                providerThread: loaded,
                modelSelection: target.modelSelection,
                runtimePolicy,
              });
              return null;
            });
            yield* Effect.logInfo("claude.keep-warm", {
              outcome: "restored",
              chats: restore.chats.length,
            });
            yield* keepWarm.restore(restore.chats, wake);
          }).pipe(
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.failCause(cause)
                : Effect.logWarning("Could not restore warm Claude chats", {
                    cause: Cause.pretty(cause),
                  }),
            ),
          ),
        );
      }
      return service;
    }),
  );

export const layer = layerWithOptions();
