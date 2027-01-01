import * as AcpRegistrySupport from "@t3tools/provider-acp-registry/server/AcpRegistrySupport";
import {
  CommandId,
  DEFAULT_MODEL,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  DEFAULT_SERVER_SETTINGS,
  type ModelSelection,
  type Project,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import { replaceHiddenModel, selectionMayBeHidden } from "@t3tools/shared/listedModels";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Cause from "effect/Cause";
import * as Console from "effect/Console";
import * as Context from "effect/Context";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import packageJson from "../package.json" with { type: "json" };
import * as ServerConfig from "./config.ts";
import * as ServiceLauncherClient from "./cloud/serviceLauncherClient.ts";
import { BOOT_SERVICE_LOG_FILE, trimServiceLog } from "./cloud/serviceLog.ts";
import { pruneServiceVersions } from "./cloud/serviceVersions.ts";
import { flushCompileCache } from "./compileCache.ts";
import * as Keybindings from "./keybindings.ts";
import * as ExternalLauncher from "./process/externalLauncher.ts";
import * as EffectWorker from "./orchestration-v2/EffectWorker.ts";
import { keepLongCommands } from "./orchestration-v2/KeptCommands.ts";
import * as LegacyV1ThreadImporter from "./orchestration-v2/legacy/LegacyV1ThreadImporter.ts";
import * as Orchestrator from "./orchestration-v2/Orchestrator.ts";
import * as ProviderRuntimeRecovery from "./orchestration-v2/ProviderRuntimeRecoveryService.ts";
import * as ProviderSessionManager from "./orchestration-v2/ProviderSessionManager.ts";
import * as ThreadLaunch from "./orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "./orchestration-v2/ThreadManagementService.ts";
import * as AuthSessions from "./persistence/AuthSessions.ts";
import * as ProjectService from "./project/ProjectService.ts";
import * as ProviderRegistry from "./provider/ProviderRegistry.ts";
import * as GitVcsDriver from "./vcs/GitVcsDriver.ts";
import * as ProjectStore from "./orchestration-v2/ProjectStore.ts";
import * as AgentAwarenessRelay from "./relay/AgentAwarenessRelay.ts";
import * as ServerLifecycleEvents from "./serverLifecycleEvents.ts";
import * as ServerSettings from "./serverSettings.ts";
import { forkParked, forkParkedChore, forkParkedFiber } from "./serverActivation.ts";
import { logManagedToolPrune, pruneLocalManagedTools } from "./provider/ManagedToolStartup.ts";
import * as AnalyticsService from "./telemetry/AnalyticsService.ts";
import * as ServerEnvironment from "./environment/ServerEnvironment.ts";
import * as EnvironmentAuth from "./auth/EnvironmentAuth.ts";
import { headlessServeOutput, formatHostForUrl, isWildcardHost } from "./startupAccess.ts";

export class ServerRuntimeStartupError extends Schema.TaggedError<ServerRuntimeStartupError>()(
  "ServerRuntimeStartupError",
  {
    mode: ServerConfig.RuntimeMode,
    host: Schema.NullOr(Schema.String),
    port: Schema.Number,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return "Server runtime startup failed before command readiness.";
  }
}

export class ServerRuntimeStartup extends Context.Service<
  ServerRuntimeStartup,
  {
    readonly awaitCommandReady: Effect.Effect<void, ServerRuntimeStartupError>;
    readonly markHttpListening: Effect.Effect<void>;
    readonly enqueueCommand: <A, E>(
      effect: Effect.Effect<A, E>,
    ) => Effect.Effect<A, E | ServerRuntimeStartupError>;
  }
>()("t3/serverRuntimeStartup") {}

interface QueuedCommand {
  readonly run: Effect.Effect<void, never>;
}

type CommandReadinessState = "pending" | "ready" | ServerRuntimeStartupError;

interface CommandGate {
  readonly awaitCommandReady: Effect.Effect<void, ServerRuntimeStartupError>;
  readonly signalCommandReady: Effect.Effect<void>;
  readonly failCommandReady: (error: ServerRuntimeStartupError) => Effect.Effect<void>;
  readonly enqueueCommand: <A, E>(
    effect: Effect.Effect<A, E>,
  ) => Effect.Effect<A, E | ServerRuntimeStartupError>;
}

const settleQueuedCommand = <A, E>(deferred: Deferred.Deferred<A, E>, exit: Exit.Exit<A, E>) =>
  Exit.isSuccess(exit)
    ? Deferred.succeed(deferred, exit.value)
    : Deferred.failCause(deferred, exit.cause);

export const makeCommandGate = Effect.gen(function* () {
  const commandReady = yield* Deferred.make<void, ServerRuntimeStartupError>();
  const commandQueue = yield* Queue.unbounded<QueuedCommand>();
  const commandReadinessState = yield* Ref.make<CommandReadinessState>("pending");

  const commandWorker = Effect.forever(
    Queue.take(commandQueue).pipe(Effect.flatMap((command) => command.run)),
  );
  yield* Effect.forkScoped(commandWorker);

  return {
    awaitCommandReady: Deferred.await(commandReady),
    signalCommandReady: Effect.gen(function* () {
      yield* Ref.set(commandReadinessState, "ready");
      yield* Deferred.succeed(commandReady, undefined).pipe(Effect.orDie);
    }),
    failCommandReady: (error) =>
      Effect.gen(function* () {
        yield* Ref.set(commandReadinessState, error);
        yield* Deferred.fail(commandReady, error).pipe(Effect.orDie);
      }),
    enqueueCommand: <A, E>(effect: Effect.Effect<A, E>) =>
      Effect.gen(function* () {
        const readinessState = yield* Ref.get(commandReadinessState);
        if (readinessState === "ready") {
          return yield* effect;
        }
        if (readinessState !== "pending") {
          return yield* readinessState;
        }

        const result = yield* Deferred.make<A, E | ServerRuntimeStartupError>();
        const admitted = yield* Deferred.make<void>();
        yield* Queue.offer(commandQueue, {
          run: Deferred.await(commandReady).pipe(
            Effect.onExit(() => Deferred.succeed(admitted, undefined)),
            Effect.flatMap(() => effect),
            Effect.exit,
            Effect.flatMap((exit) => settleQueuedCommand(result, exit)),
          ),
        });
        yield* Deferred.await(admitted).pipe(Effect.withSpan("server.startup.command.wait"));
        return yield* Deferred.await(result);
      }),
  } satisfies CommandGate;
});

// Reads only the row count on the read-only SQLite worker so startup telemetry
// never loads and decodes the full thread shell (which blocked initial client
// shell snapshots for seconds on large databases).
export const countHeartbeatThreads = Effect.gen(function* () {
  const sqlOption = yield* Effect.serviceOption(SqlClient.SqlClient);
  if (Option.isSome(sqlOption)) {
    const sql = sqlOption.value;
    const rows = yield* sql<{ readonly count: number }>`
      SELECT COUNT(*) AS count
      FROM orchestration_v2_projection_threads
      WHERE deleted_at IS NULL
    `.pipe(NodeSqliteClient.readOnly);
    return Number(rows[0]?.count ?? 0);
  }
  const threads = yield* ThreadManagement.ThreadManagementService;
  const shellSnapshot = yield* threads.getShellSnapshot();
  return shellSnapshot.threads.length + shellSnapshot.archivedThreads.length;
});

const recordStartupHeartbeat = Effect.gen(function* () {
  const analytics = yield* AnalyticsService.AnalyticsService;
  const projects = yield* ProjectService.ProjectService;

  const { threadCount, projectCount } = yield* Effect.all({
    projects: projects.snapshot,
    threadCount: countHeartbeatThreads,
  }).pipe(
    Effect.map(({ projects: projectSnapshot, threadCount }) => ({
      projectCount: projectSnapshot.projects.length,
      threadCount,
    })),
    Effect.catch((cause) =>
      Effect.logWarning("failed to gather V2 startup counts for telemetry", {
        cause,
      }).pipe(
        Effect.as({
          threadCount: 0,
          projectCount: 0,
        }),
      ),
    ),
  );

  yield* analytics.record("server.boot.heartbeat", {
    threadCount,
    projectCount,
  });
});

export const getAutoBootstrapThreadModelSelection = (): ModelSelection => ({
  instanceId: ProviderInstanceId.make("codex"),
  model: DEFAULT_MODEL,
});

interface AutoBootstrapWelcomeTargets {
  readonly bootstrapProjectId?: ProjectId;
  readonly bootstrapThreadId?: ThreadId;
  readonly bootstrapProjectCreated?: boolean;
  readonly bootstrapThreadCreated?: boolean;
}

export const autoPullProjects = Effect.fn("autoPullProjects")(function* (
  projects: ReadonlyArray<Pick<Project, "id" | "workspaceRoot" | "autoPull">>,
  settings = DEFAULT_SERVER_SETTINGS,
) {
  const git = yield* GitVcsDriver.GitVcsDriver;
  const workspaceRoots = [
    ...new Set(
      projects
        .filter((project) => resolveProjectSettings(settings, project.id).settings.defaultAutoPull)
        .map((project) => project.workspaceRoot),
    ),
  ];

  yield* Effect.forEach(
    workspaceRoots,
    (cwd) =>
      Effect.gen(function* () {
        const status = yield* git.statusDetails(cwd);
        if (
          !status.isRepo ||
          !status.isDefaultBranch ||
          !status.hasUpstream ||
          status.hasWorkingTreeChanges ||
          status.aheadCount > 0
        ) {
          yield* Effect.logDebug("Skipped automatic project pull", {
            cwd,
            reason: !status.isRepo
              ? "not-a-repository"
              : !status.isDefaultBranch
                ? "not-on-default-branch"
                : !status.hasUpstream
                  ? "no-upstream"
                  : status.hasWorkingTreeChanges
                    ? "working-tree-changes"
                    : "local-commits",
          });
          return;
        }

        if (status.behindCount <= 0) return;

        const result = yield* git.pullCurrentBranch(cwd, status.branch);
        yield* Effect.logDebug("Automatic project pull completed", {
          cwd,
          status: result.status,
          refName: result.refName,
        });
      }).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Automatic project pull failed", {
            cwd,
            cause,
          }),
        ),
      ),
    { concurrency: 4, discard: true },
  );
});

export const resolveWelcomeBase = Effect.gen(function* () {
  const serverConfig = yield* ServerConfig.ServerConfig;
  const segments = serverConfig.cwd.split(/[/\\]/).filter(Boolean);
  const projectName = segments[segments.length - 1] ?? "project";

  return {
    cwd: serverConfig.cwd,
    projectName,
  } as const;
});

/** Pick the same initial chat as the shell snapshot without hydrating sidebar rows. */
export const findBootstrapThreadId = Effect.fn("ServerRuntimeStartup.findBootstrapThreadId")(
  function* (projectId: ProjectId) {
    const sql = yield* SqlClient.SqlClient;
    const [row] = yield* sql<{ readonly thread_id: string }>`
      SELECT thread_id
      FROM orchestration_v2_projection_threads
      WHERE project_id = ${projectId}
        AND deleted_at IS NULL
        AND archived_at IS NULL
        AND json_extract(payload_json, '$.lineage.relationshipToParent') IS NOT 'subagent'
      ORDER BY updated_at ASC, thread_id ASC
      LIMIT 1
    `.pipe(NodeSqliteClient.readOnly);
    return row === undefined ? undefined : ThreadId.make(row.thread_id);
  },
);

/**
 * The project and first chat for the folder the server was started in. Only a convenience: when
 * it cannot be made (its provider is switched off, say), the server starts without it.
 */
export const resolveAutoBootstrapWelcomeTargets = Effect.gen(function* () {
  const crypto = yield* Crypto.Crypto;
  const randomUUID = crypto.randomUUIDv4();
  const serverConfig = yield* ServerConfig.ServerConfig;
  const projects = yield* ProjectService.ProjectService;
  const threadLaunch = yield* ThreadLaunch.ThreadLaunchService;
  const path = yield* Path.Path;

  if (!serverConfig.autoBootstrapProjectFromCwd) return {};

  // Project creation has no user model choice; only the bootstrap thread
  // gets an automatic selection, and an explicit project default wins.
  const { project, created } = yield* projects.bootstrap({
    commandId: CommandId.make(yield* randomUUID),
    projectId: ProjectId.make(yield* randomUUID),
    title: path.basename(serverConfig.cwd) || "project",
    workspaceRoot: serverConfig.cwd,
  });
  // First-run setup must distinguish an empty starter chat from the user's existing work.
  const projectTarget = { bootstrapProjectId: project.id, bootstrapProjectCreated: created };
  const existingThreadId = yield* findBootstrapThreadId(project.id);
  if (existingThreadId !== undefined) {
    return { ...projectTarget, bootstrapThreadId: existingThreadId, bootstrapThreadCreated: false };
  }

  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const settings = yield* serverSettings.getSettings;
  const projectSettings = resolveProjectSettings(settings, project.id, project).settings;
  const preferred = projectSettings.defaultModelSelection ?? getAutoBootstrapThreadModelSelection();
  const modelSelection = selectionMayBeHidden(settings, preferred)
    ? yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry).pipe(
        Effect.flatMap((registry) =>
          Option.isSome(registry) ? registry.value.getProviders : Effect.succeed([]),
        ),
        Effect.map((providers) =>
          replaceHiddenModel({ settings, providers }, project.id, preferred),
        ),
      )
    : preferred;
  if (modelSelection === null) return projectTarget;
  const launched = yield* threadLaunch.launch({
    commandId: CommandId.make(yield* randomUUID),
    projectId: project.id,
    title: "New thread",
    modelSelection,
    interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
    runtimeMode: projectSettings.defaultRuntimeMode,
    workspaceStrategy: { type: "root" },
    createdBy: "system",
    creationSource: "server",
  });
  return {
    ...projectTarget,
    bootstrapThreadId: launched.threadId,
    bootstrapThreadCreated: !launched.resumed,
  } satisfies AutoBootstrapWelcomeTargets;
}).pipe(
  Effect.catch((cause) =>
    Effect.logWarning("Could not prepare a first chat for the start folder", { cause }).pipe(
      Effect.as<AutoBootstrapWelcomeTargets>({}),
    ),
  ),
);

const resolveStartupBrowserTarget = Effect.gen(function* () {
  const serverConfig = yield* ServerConfig.ServerConfig;
  const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
  const localUrl = `http://localhost:${serverConfig.port}`;
  const bindUrl =
    serverConfig.host && !isWildcardHost(serverConfig.host)
      ? `http://${formatHostForUrl(serverConfig.host)}:${serverConfig.port}`
      : localUrl;
  const baseTarget = serverConfig.devUrl?.toString() ?? bindUrl;
  return serverConfig.mode === "desktop"
    ? baseTarget
    : yield* serverAuth.issueStartupPairingUrl(baseTarget);
});

const maybeOpenBrowser = (target: string) =>
  Effect.gen(function* () {
    const serverConfig = yield* ServerConfig.ServerConfig;
    if (serverConfig.noBrowser) {
      return;
    }
    const externalLauncher = yield* ExternalLauncher.ExternalLauncher;

    yield* externalLauncher.launchBrowser(target).pipe(
      Effect.catch(() =>
        Effect.logInfo("browser auto-open unavailable", {
          hint: `Open ${target} in your browser.`,
        }),
      ),
    );
  });

const runStartupPhase = <A, E, R>(phase: string, effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    // Attributes on the span itself, not annotateSpans: an annotation follows
    // every fiber forked inside the phase, such as the effect worker, for the
    // life of the server.
    Effect.withSpan(`server.startup.${phase}`, { attributes: { "startup.phase": phase } }),
  );

interface StartupOptions {
  readonly activate?: Effect.Effect<void>;
  readonly awaitAuxiliaryParked?: Effect.Effect<void>;
  readonly abort?: (error: ServerRuntimeStartupError) => Effect.Effect<void>;
}

export const startEffectWorkerWithRelay = Effect.fn(
  "ServerRuntimeStartup.startEffectWorkerWithRelay",
)(function* <WorkerContext, RelayContext>(input: {
  readonly runWorker: Effect.Effect<void, never, WorkerContext>;
  readonly startRelay: Effect.Effect<void, never, RelayContext>;
  readonly workerFiberRef: Ref.Ref<Fiber.Fiber<void, never> | null>;
}) {
  const workerFiber = yield* forkParkedFiber(input.runWorker);
  yield* Ref.set(input.workerFiberRef, workerFiber);
  yield* input.startRelay.pipe(
    Effect.onExit((exit) => {
      if (Exit.isSuccess(exit)) {
        return Effect.void;
      }
      return Ref.getAndSet(input.workerFiberRef, null).pipe(
        Effect.flatMap((ownedWorkerFiber) =>
          ownedWorkerFiber === null
            ? Effect.void
            : Fiber.interrupt(ownedWorkerFiber).pipe(Effect.asVoid),
        ),
      );
    }),
  );
});

export function runOrderedV2StartupPhases<
  Import,
  Recovery,
  Bootstrap,
  ImportError,
  RecoveryError,
  DelegationError,
  WorkerError,
  BootstrapError,
  ImportContext,
  RecoveryContext,
  DelegationContext,
  WorkerContext,
  BootstrapContext,
>(input: {
  readonly importLegacyShells: Effect.Effect<Import, ImportError, ImportContext>;
  readonly recover: Effect.Effect<Recovery, RecoveryError, RecoveryContext>;
  /** Settles delegated tasks whose runs recovery just terminalized. */
  readonly recoverDelegatedTasks: Effect.Effect<void, DelegationError, DelegationContext>;
  readonly startEffectWorker: Effect.Effect<void, WorkerError, WorkerContext>;
  readonly autoBootstrap: Effect.Effect<Bootstrap, BootstrapError, BootstrapContext>;
}) {
  return Effect.gen(function* () {
    yield* input.importLegacyShells;
    const recovery = yield* input.recover;
    yield* input.recoverDelegatedTasks;
    yield* input.startEffectWorker;
    const bootstrap = yield* input.autoBootstrap;
    return { recovery, bootstrap } as const;
  });
}

const make = (options?: StartupOptions) =>
  Effect.gen(function* () {
    const serverConfig = yield* ServerConfig.ServerConfig;
    const keybindings = yield* Keybindings.Keybindings;
    const legacyV1ThreadImporter = yield* LegacyV1ThreadImporter.LegacyV1ThreadImporter;
    const providerRuntimeRecovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const providerSessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
    const agentAwarenessRelay = yield* AgentAwarenessRelay.AgentAwarenessRelay;
    const lifecycleEvents = yield* ServerLifecycleEvents.ServerLifecycleEvents;
    const serverSettings = yield* ServerSettings.ServerSettingsService;
    const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;
    const crypto = yield* Crypto.Crypto;
    const launcher = yield* ServiceLauncherClient.ServiceLauncherClient;

    const keepCommands = keepLongCommands.pipe(
      Effect.provideContext(yield* Effect.context<Effect.Services<typeof keepLongCommands>>()),
    );
    const commandGate = yield* makeCommandGate;
    const httpListening = yield* Deferred.make<void>();
    const effectWorkerFiber = yield* Ref.make<Fiber.Fiber<void, never> | null>(null);

    yield* Effect.addFinalizer(() =>
      Effect.gen(function* () {
        yield* commandGate.failCommandReady(
          new ServerRuntimeStartupError({
            mode: serverConfig.mode,
            host: serverConfig.host ?? null,
            port: serverConfig.port,
            cause: "Server runtime is shutting down.",
          }),
        );
        yield* providerRuntimeRecovery.beginShutdown;
        const workerFiber = yield* Ref.getAndSet(effectWorkerFiber, null);
        if (workerFiber !== null) {
          yield* Fiber.interrupt(workerFiber).pipe(Effect.ignore);
        }
        yield* providerRuntimeRecovery.prepareForShutdown.pipe(
          Effect.ensuring(keepCommands),
          Effect.ensuring(providerSessions.shutdown),
        );
        const reconciliation = yield* providerRuntimeRecovery.reconcile("shutdown");
        yield* Effect.logInfo("V2 orchestration shutdown reconciliation completed", reconciliation);
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("V2 orchestration shutdown reconciliation failed", {
            cause: Cause.pretty(cause),
          }),
        ),
      ),
    );

    const startup = Effect.gen(function* () {
      yield* Effect.logDebug("startup phase: starting keybindings runtime");
      yield* runStartupPhase(
        "keybindings.start",
        keybindings.start.pipe(
          Effect.catch((error) =>
            Effect.logWarning("failed to start keybindings runtime", {
              path: error.configPath,
              detail: error.detail,
              cause: error.cause,
            }),
          ),
        ),
      );

      yield* Effect.logDebug("startup phase: starting server settings runtime");
      yield* runStartupPhase(
        "settings.start",
        serverSettings.start.pipe(
          Effect.catch((error) =>
            Effect.logWarning("failed to start server settings runtime", {
              path: error.settingsPath,
              operation: error.operation,
              providerInstanceId: error.providerInstanceId,
              environmentVariable: error.environmentVariable,
              cause: error.cause,
            }),
          ),
        ),
      );

      const welcomeBase = yield* resolveWelcomeBase;
      const environment = yield* serverEnvironment.getDescriptor;
      const legacyMigrationThreadCount = yield* legacyV1ThreadImporter.pendingThreadCount;
      if (legacyMigrationThreadCount > 0) {
        yield* lifecycleEvents.publish({
          version: 1,
          type: "legacyThreadMigration",
          payload: {
            status: "running",
            totalThreadCount: legacyMigrationThreadCount,
          },
        });
      }
      const { recovery, bootstrap: bootstrapTargets } = yield* runOrderedV2StartupPhases({
        importLegacyShells: runStartupPhase(
          "orchestration-v2.legacy-v1.import-shells",
          legacyV1ThreadImporter.reconcileShells.pipe(
            Effect.tap((summary) =>
              summary.importedThreadCount === 0
                ? Effect.void
                : Effect.logInfo("Imported legacy v1 thread shells", summary),
            ),
          ),
        ),
        recover: runStartupPhase("orchestration-v2.recovery", providerRuntimeRecovery.recover),
        recoverDelegatedTasks: runStartupPhase(
          "orchestration-v2.delegated-tasks.recover",
          orchestrator.recoverDelegatedTasks,
        ),
        startEffectWorker: runStartupPhase(
          "orchestration-v2.effect-worker.start",
          startEffectWorkerWithRelay({
            runWorker: EffectWorker.runDaemon,
            startRelay: agentAwarenessRelay.start(),
            workerFiberRef: effectWorkerFiber,
          }),
        ),
        autoBootstrap: (serverConfig.autoBootstrapProjectFromCwd
          ? runStartupPhase(
              "welcome.autobootstrap",
              resolveAutoBootstrapWelcomeTargets.pipe(Effect.provideService(Crypto.Crypto, crypto)),
            )
          : Effect.succeed({})
        ).pipe(Effect.map((targets): AutoBootstrapWelcomeTargets => targets)),
      });
      yield* Effect.logInfo("V2 orchestration recovery completed", recovery);
      // Resume eligible queues, including restart holds whose continuation
      // finished just before another restart.
      yield* runStartupPhase(
        "orchestration-v2.queued-wakes.resume",
        orchestrator.resumeQueuedRuns.pipe(
          Effect.tap((resumed) =>
            resumed === 0
              ? Effect.void
              : Effect.logInfo("Resumed queued wakes after restart", { threads: resumed }),
          ),
        ),
      ).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Failed to resume queued wakes after restart", { cause }),
        ),
      );
      const acpCatalog = yield* AcpRegistrySupport.AcpRegistryCatalog;
      yield* runStartupPhase(
        "tools.prune",
        Effect.all([
          acpCatalog.pruneManagedVersions(),
          pruneLocalManagedTools(serverConfig.baseDir),
        ]).pipe(Effect.flatMap((results) => logManagedToolPrune(results.flat()))),
      ).pipe(
        // A version in use right after a start, or a look at the programs that failed, gets its turn.
        Effect.repeat(Schedule.spaced("1 day")),
        forkParkedChore,
      );
      if (launcher.managed) {
        const path = yield* Path.Path;
        yield* runStartupPhase(
          "service-versions.prune",
          pruneServiceVersions({
            baseDir: serverConfig.baseDir,
            currentVersion: packageJson.version,
          }),
        ).pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Could not remove old versions of the server", { cause }),
          ),
          forkParkedChore,
        );
        yield* Effect.tryPromise(() =>
          trimServiceLog(path.join(serverConfig.logsDir, BOOT_SERVICE_LOG_FILE)),
        ).pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Could not shorten the service log", { cause }),
          ),
          Effect.repeat(Schedule.spaced("1 day")),
          forkParkedChore,
        );
      }
      yield* runStartupPhase("sign-ins.prune", AuthSessions.pruneExpiredRenewals).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Could not remove old expired sign-ins", { cause }),
        ),
        forkParkedChore,
      );
      yield* runStartupPhase(
        "orchestration-v2.replayed-history",
        providerRuntimeRecovery.hideReplayedHistory,
      ).pipe(forkParked);
      // Runs after activation: the status check fetches every enabled project's
      // remote, and awaiting it here held command readiness for that long.
      yield* runStartupPhase(
        "projects.auto-pull",
        Effect.gen(function* () {
          const projects = yield* (yield* ProjectStore.ProjectStoreV2).listShells();
          const settings = yield* serverSettings.getSettings;
          yield* autoPullProjects(projects, settings);
        }),
      ).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Failed to load projects for automatic pull", { cause }),
        ),
        forkParked,
      );

      const importPendingTranscripts = legacyV1ThreadImporter.importPendingTranscripts.pipe(
        Effect.tap((summary) =>
          summary.importedThreadCount === 0
            ? Effect.void
            : Effect.logInfo("Hydrated legacy v1 thread transcripts", summary),
        ),
      );
      yield* (
        legacyMigrationThreadCount > 0
          ? importPendingTranscripts.pipe(
              // Also after a failure, which the next start tries again: nothing is under way.
              Effect.ensuring(
                lifecycleEvents.publish({
                  version: 1,
                  type: "legacyThreadMigration",
                  payload: {
                    status: "complete",
                    totalThreadCount: legacyMigrationThreadCount,
                  },
                }),
              ),
            )
          : importPendingTranscripts
      ).pipe(forkParked);

      yield* forkParked(
        Effect.gen(function* () {
          yield* Effect.logDebug("startup phase: recording startup heartbeat");
          yield* recordStartupHeartbeat.pipe(
            Effect.withSpan("server.startup.heartbeat.record", {
              attributes: { "startup.phase": "heartbeat.record" },
            }),
            Effect.ignoreCause({ log: true }),
          );
          if (serverConfig.startupPresentation === "headless") {
            yield* Effect.logDebug("startup phase: headless access info");
            const output = yield* headlessServeOutput({ serviceManaged: launcher.managed });
            yield* runStartupPhase("headless.output", Console.log(output));
          } else {
            yield* Effect.logDebug("startup phase: browser open check");
            const startupBrowserTarget = yield* resolveStartupBrowserTarget;
            if (serverConfig.mode !== "desktop") {
              yield* Effect.logInfo(
                "Authentication required. Open SSHCode using the pairing URL.",
              ).pipe(Effect.annotateLogs({ pairingUrl: startupBrowserTarget }));
            }
            yield* runStartupPhase("browser.open", maybeOpenBrowser(startupBrowserTarget));
          }
        }),
      );

      yield* Effect.logDebug("startup phase: waiting for http listener");
      yield* runStartupPhase("http.wait", Deferred.await(httpListening));
      yield* runStartupPhase(
        "auxiliary-roots.parked",
        options?.awaitAuxiliaryParked ?? Effect.void,
      );

      const updateOutcome = yield* launcher.prepareTrial;

      yield* Effect.logDebug("startup phase: publishing welcome event", {
        environmentId: environment.environmentId,
        cwd: welcomeBase.cwd,
        projectName: welcomeBase.projectName,
        bootstrapProjectId: bootstrapTargets.bootstrapProjectId,
        bootstrapThreadId: bootstrapTargets.bootstrapThreadId,
      });
      yield* runStartupPhase(
        "welcome.publish",
        lifecycleEvents.publish({
          version: 1,
          type: "welcome",
          payload: {
            environment,
            ...welcomeBase,
            ...bootstrapTargets,
          },
        }),
      );

      yield* options?.activate ?? Effect.void;
      yield* Effect.logDebug("Accepting commands");
      yield* commandGate.signalCommandReady;
      yield* Effect.logDebug("startup phase: publishing ready event");
      yield* runStartupPhase(
        "ready.publish",
        lifecycleEvents.publish({
          version: 1,
          type: "ready",
          payload: {
            at: DateTime.formatIso(yield* DateTime.now),
            environment,
            ...(updateOutcome === undefined ? {} : { updateOutcome }),
          },
        }),
      );
      yield* Effect.logDebug("startup phase: complete");
      yield* flushCompileCache;
    }).pipe(
      Effect.withSpan("server.startup", {
        kind: "server",
        root: true,
        attributes: {
          "server.mode": serverConfig.mode,
          "server.port": serverConfig.port,
          "server.host": serverConfig.host ?? "default",
        },
      }),
    );

    yield* Effect.forkScoped(
      Effect.exit(startup).pipe(
        Effect.flatMap((startupExit) => {
          if (Exit.isSuccess(startupExit)) return Effect.void;
          const error = new ServerRuntimeStartupError({
            mode: serverConfig.mode,
            host: serverConfig.host ?? null,
            port: serverConfig.port,
            cause: startupExit.cause,
          });
          return Effect.logError("server runtime startup failed", {
            cause: Cause.pretty(startupExit.cause),
          }).pipe(
            Effect.andThen(commandGate.failCommandReady(error)),
            Effect.andThen(options?.abort?.(error) ?? Effect.void),
          );
        }),
      ),
    );

    return {
      awaitCommandReady: commandGate.awaitCommandReady,
      markHttpListening: Deferred.succeed(httpListening, undefined),
      enqueueCommand: commandGate.enqueueCommand,
    } satisfies ServerRuntimeStartup["Service"];
  });

export const layerWithOptions = (options?: StartupOptions) =>
  Layer.effect(ServerRuntimeStartup, make(options));
