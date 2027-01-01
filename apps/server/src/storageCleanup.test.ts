import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Context from "effect/Context";
import * as Crypto from "effect/Crypto";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Schema from "effect/Schema";
import { SCAN_CACHE_FILE_NAME } from "./usage/usageScanCache.ts";
import { TestClock } from "effect/testing";
import * as SqlClient from "effect/sql/SqlClient";
import {
  DEFAULT_SERVER_SETTINGS,
  GitCommandError,
  StorageCleanupReport,
  type WorktreeKeepWhen,
  type StorageCleanupSettings,
} from "@t3tools/contracts";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ServerConfig from "./config.ts";
import * as SideChatService from "./sideChat/SideChatService.ts";
import * as ChatTemp from "./provider/ChatTemp.ts";
import * as StorageCleanup from "./storageCleanup.ts";
import {
  recycledWorktreeRecordName,
  WARM_WORKTREES_DIRECTORY,
  warmWorktreeRecordName,
} from "./worktreesDirectory.ts";
import * as ExecutionResources from "./execution/ExecutionResources.ts";
import * as GitVcsDriver from "./vcs/GitVcsDriver.ts";
import * as GitManager from "./git/GitManager.ts";
import * as Settings from "./serverSettings.ts";
import * as WarmWorktreePool from "./project/WarmWorktreePool.ts";
import * as ProjectionStore from "./orchestration-v2/ProjectionStore.ts";
import * as ProviderSessionManager from "./orchestration-v2/ProviderSessionManager.ts";
import * as ProjectStore from "./orchestration-v2/ProjectStore.ts";
import * as Orchestrator from "./orchestration-v2/Orchestrator.ts";
import * as TerminalManager from "./terminal/Manager.ts";
import { CodexProviderCapabilitiesV2 } from "./orchestration-v2/Adapters/CodexAdapterV2.ts";
import { ServerActivation } from "./serverActivation.ts";
import { withWorkspaceLease } from "./workspace/workspaceLease.ts";
import * as QuickFiles from "./process/QuickFiles.ts";
import { describe, expect, it } from "@effect/vitest";
import {
  EventId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import {
  storageCleanupActivityAt,
  storageCleanupPullRequestMerged,
  storageCleanupThreadIdle,
} from "./storageCleanup.ts";

const NOW_MS = Date.parse("2026-06-10T12:00:00.000Z");
const DAY_MS = 24 * 60 * 60 * 1_000;
const decodeCleanupReport = Schema.decodeSync(StorageCleanupReport);

function at(offsetMs: number): DateTime.Utc {
  return DateTime.makeUnsafe(NOW_MS + offsetMs);
}

function shell(overrides: Partial<OrchestrationV2ThreadShell> = {}): OrchestrationV2ThreadShell {
  return {
    id: ThreadId.make("thread-1"),
    projectId: ProjectId.make("project-1"),
    title: "Thread",
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: {
      rootThreadId: ThreadId.make("thread-1"),
      parentThreadId: null,
      relationshipToParent: null,
    },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    activeRunId: null,
    latestVisibleMessage: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    lastVisitedAt: null,
    deletedAt: null,
    branch: null,
    linkedPullRequest: null,
    status: "idle",
    activityRunStatus: null,
    pendingRuntimeRequest: null,
    pendingBackgroundTasks: [],
    latestRunId: null,
    latestRunRequestedAt: null,
    latestRunStartedAt: null,
    latestRunCompletedAt: null,
    latestUserMessageAt: null,
    createdAt: at(-30 * DAY_MS),
    updatedAt: at(-10 * DAY_MS),
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    pinnedAt: null,
    ...overrides,
  };
}

describe("V2 storage cleanup eligibility", () => {
  const candidate = () => shell({ branch: "feature", worktreePath: "/worktrees/feature" });

  it("allows an idle worktree and rejects the project checkout", () => {
    expect(storageCleanupThreadIdle(candidate(), NOW_MS)).toBe(true);
    expect(storageCleanupThreadIdle(shell(), NOW_MS)).toBe(false);
  });

  it.each(["running", "starting", "preparing", "waiting", "queued"] as const)(
    "retains a worktree while its thread is %s",
    (status) => {
      expect(storageCleanupThreadIdle(candidateWithStatus(status), NOW_MS)).toBe(false);
    },
  );

  it.each(["idle", "completed", "interrupted", "failed", "cancelled", "rolled_back"] as const)(
    "allows cleanup once its thread is %s",
    (status) => {
      expect(storageCleanupThreadIdle(candidateWithStatus(status), NOW_MS)).toBe(true);
    },
  );

  it.each(["completed", "interrupted", "cancelled", "rolled_back"] as const)(
    "retains %s while background work is pending",
    (status) => {
      expect(
        storageCleanupThreadIdle(
          {
            ...candidateWithStatus(status),
            pendingBackgroundTasks: [{ taskId: "task-1", kind: "command" }],
          },
          NOW_MS,
        ),
      ).toBe(false);
    },
  );

  it.each(["completed", "interrupted", "cancelled", "rolled_back"] as const)(
    "retains %s while a runtime request is pending",
    (status) => {
      expect(
        storageCleanupThreadIdle(
          {
            ...candidateWithStatus(status),
            pendingRuntimeRequest: {
              id: RuntimeRequestId.make("request-1"),
              kind: "command",
              createdAt: at(0),
            },
          },
          NOW_MS,
        ),
      ).toBe(false);
    },
  );

  it("retains an active run even if the shell status is idle", () => {
    expect(
      storageCleanupThreadIdle({ ...candidate(), activeRunId: RunId.make("run") }, NOW_MS),
    ).toBe(false);
  });

  it("retains a failed turn that is about to be tried again", () => {
    expect(
      storageCleanupThreadIdle(
        { ...candidateWithStatus("failed"), providerRetryAt: "2026-06-10T12:05:00.000Z" },
        NOW_MS,
      ),
    ).toBe(false);
  });

  it("retains a queued prompt before the new run has been projected", () => {
    expect(
      storageCleanupThreadIdle({ ...candidate(), latestUserMessageAt: at(-1_000) }, NOW_MS),
    ).toBe(false);
  });

  it("uses V2 run activity instead of metadata refreshes for retention", () => {
    const thread = candidate();
    const runTime = at(-3 * DAY_MS);
    expect(
      storageCleanupActivityAt({ ...thread, latestRunCompletedAt: runTime, updatedAt: at(0) }),
    ).toBe(DateTime.toEpochMillis(runTime));
  });

  function candidateWithStatus(status: OrchestrationV2ThreadShell["status"]) {
    return { ...candidate(), status };
  }
});

describe("why a cleanup failed", () => {
  it.effect("names no file system or database call, and keeps Git's own words", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const missing = yield* fs.stat("/no/such/folder").pipe(Effect.flip);
      expect(StorageCleanup.cleanupFailureReason(missing)).toBe(
        "SSHCode could not read or remove a file here. Check who may change this folder.",
      );
      const locked = new GitCommandError({
        operation: "test",
        command: "git worktree remove",
        cwd: "/",
        detail: "fatal: cannot remove a locked working tree\nhint: unlock it",
      });
      expect(StorageCleanup.cleanupFailureReason(locked)).toBe(
        "git worktree remove: fatal: cannot remove a locked working tree",
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("merged pull request cleanup", () => {
  const HEAD_SHA = "a".repeat(40);
  const integrated = {
    branch: "feature",
    defaultBranch: "main",
    headSha: HEAD_SHA,
    integrated: true,
  };
  const squashed = { ...integrated, integrated: false };
  const pullRequest = (
    overrides: Partial<NonNullable<Parameters<typeof storageCleanupPullRequestMerged>[0]>> = {},
  ) => ({
    state: "merged" as const,
    headRef: "feature",
    baseRef: "main",
    headSha: HEAD_SHA,
    ...overrides,
  });

  it("removes a worktree whose head reached the default branch through a merged pull request", () => {
    expect(storageCleanupPullRequestMerged(pullRequest({ headSha: null }), integrated)).toBe(true);
  });

  it("removes a squash-merged worktree when the pull request names its exact head", () => {
    expect(storageCleanupPullRequestMerged(pullRequest(), squashed)).toBe(true);
  });

  it.each([
    ["has a later commit than the merged head", { headSha: "c".repeat(40) }],
    ["was merged into a release branch", { baseRef: "release" }],
    ["was merged into its stack parent", { baseRef: "stack-parent" }],
    ["was merged without a reported head commit", { headSha: null }],
    ["belongs to a different branch", { headRef: "other" }],
    ["is still open", { state: "open" }],
    ["was closed without merging", { state: "closed" }],
  ] as const)("keeps a squash worktree whose pull request %s", (_name, overrides) => {
    expect(storageCleanupPullRequestMerged(pullRequest(overrides), squashed)).toBe(false);
  });

  it("keeps a worktree with no pull request, or one that is not merged", () => {
    expect(storageCleanupPullRequestMerged(null, squashed)).toBe(false);
    expect(storageCleanupPullRequestMerged(null, integrated)).toBe(false);
    expect(storageCleanupPullRequestMerged(pullRequest({ state: "open" }), integrated)).toBe(false);
  });
});

const cleanupFixture = (
  storageCleanup: StorageCleanupSettings = {
    ...DEFAULT_SERVER_SETTINGS.storageCleanup,
    worktreeAfterDays: 8,
    worktreeOnDelete: true,
  },
  includeGitLeftovers = false,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const config = yield* ServerConfig.ServerConfig;
    const git = yield* GitVcsDriver.GitVcsDriver;
    const repo = yield* fs
      .makeTempDirectoryScoped({ prefix: "cleanup-repo-" })
      .pipe(Effect.flatMap(fs.realPath));
    const command = (cwd: string, args: string[]) =>
      git.execute({ operation: "cleanup-test", cwd, args });
    yield* command(repo, ["init", "-b", "main"]);
    yield* command(repo, ["config", "user.email", "cleanup@example.test"]);
    yield* command(repo, ["config", "user.name", "Cleanup test"]);
    yield* fs.writeFileString(`${repo}/tracked.txt`, "original\n");
    yield* fs.writeFileString(`${repo}/.gitignore`, ".env\ndist/\nnode_modules/\n");
    yield* command(repo, ["add", "."]);
    yield* command(repo, ["commit", "-m", "initial"]);
    yield* fs.makeDirectory(config.worktreesDir, { recursive: true });
    // Reports canonicalize managed roots, including macOS's /var alias.
    const worktreesDir = yield* fs.realPath(config.worktreesDir);
    const worktree = `${worktreesDir}/feature`;
    yield* command(repo, ["worktree", "add", "-b", "feature", worktree]);
    // worktreeOnDelete lets domain events request sweeps once a test calls activate.
    let settings: import("@t3tools/contracts").ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      storageCleanup,
    };
    let threads = [shell({ branch: "feature", worktreePath: worktree })];
    let deletedThreads: typeof threads = [];
    let storedWorktreePaths: string[] = [worktree];
    let projectRoots = [repo];
    let editBeforeRemoval = false;
    let writeAfterFailure = false;
    let writeAfterClean = false;
    let replaceBeforeClean = false;
    let openSessionCwd: string | null = null;
    let damagedSessions: { provider_session_id: string; payload_json: string }[] = [];
    let sessionLive = true;
    let monitorOwnsCwd = false;
    let monitorStartsBeforeRemoval = false;
    let headReads = 0;
    let fullStatusCalls = 0;
    let snapshotReads = 0;
    let staleRuns: { threadId: string; runId: string }[] = [];
    let unreadableChat: string | undefined;
    const pendingCleanup = new Set<string>();
    const cancelledRuns: unknown[] = [];
    let events: Stream.Stream<OrchestrationV2DomainEvent> = Stream.empty;
    const activated = yield* Deferred.make<void>();
    const resourceContext = yield* Layer.build(ExecutionResources.layer);
    const ownership = Context.get(resourceContext, ExecutionResources.ExecutionResources);
    const makeResource = (kind: "monitor" | "subagent"): ExecutionResources.ExecutionResource => ({
      id: "test-execution",
      owner: { threadId: ThreadId.make("owner"), taskId: "task" },
      workspace: { type: "local", cwd: `${worktree}/nested` },
      state: "running",
      cleanupPin: true,
      stop:
        kind === "monitor"
          ? { type: "monitor", monitorId: "monitor" }
          : { type: "subagent", threadId: ThreadId.make("child") },
    });
    let ownedKind: "monitor" | "subagent" = "monitor";
    for (const kind of ["monitor", "subagent"] as const) {
      yield* ownership.register(kind, {
        query: () =>
          Effect.sync(() => (monitorOwnsCwd && ownedKind === kind ? [makeResource(kind)] : [])),
        stop: () => Effect.void,
      });
    }
    const context = yield* Layer.build(
      StorageCleanup.layer.pipe(
        Layer.provide(
          Layer.mock(SideChatService.SideChatService)({ removeDeleted: () => Effect.void }),
        ),
      ),
    ).pipe(
      Effect.provideService(GitVcsDriver.GitVcsDriver, {
        ...git,
        execute: (input) =>
          Effect.gen(function* () {
            if (editBeforeRemoval && input.args.includes("remove"))
              yield* fs.writeFileString(`${worktree}/tracked.txt`, "late edit\n");
            const result = yield* git.execute(input);
            if (replaceBeforeClean && input.args.includes("remove") && result.exitCode !== 0) {
              replaceBeforeClean = false;
              yield* fs.rename(worktree, worktree + "-old");
              yield* fs.makeDirectory(worktree);
              yield* command(worktree, ["init", "-b", "feature"]);
              yield* fs.writeFileString(`${worktree}/draft`, "separate repository");
            }
            if (writeAfterClean && input.args.includes("clean") && result.exitCode !== 0)
              yield* fs.writeFileString(`${worktree}/protected`, "keep");
            if (writeAfterFailure && input.args.includes("remove") && result.exitCode !== 0)
              yield* fs.writeFileString(`${worktree}/draft`, "mine");
            return result;
          }),
        resolveCommit: (input) =>
          Effect.gen(function* () {
            const result = yield* git.resolveCommit(input);
            if (
              input.cwd === worktree &&
              input.revision === "HEAD" &&
              ++headReads > 1 &&
              monitorStartsBeforeRemoval
            )
              monitorOwnsCwd = true;
            return result;
          }),
        statusDetailsLocal: (...args) => {
          fullStatusCalls++;
          return git.statusDetailsLocal(...args);
        },
      }),
      Effect.provideService(Settings.ServerSettingsService, {
        getSettings: Effect.sync(() => settings),
        subscribeChanges: Effect.succeed(Stream.empty),
      } as unknown as Settings.ServerSettingsService["Service"]),
      Effect.provideService(ProjectStore.ProjectStoreV2, {
        list: () => Effect.sync(() => projectRoots.map((workspaceRoot) => ({ workspaceRoot }))),
        listShells: () =>
          Effect.sync(() =>
            projectRoots.map((workspaceRoot, index) => ({
              id: ProjectId.make(`project-${index + 1}`),
              workspaceRoot,
            })),
          ),
      } as unknown as ProjectStore.ProjectStoreV2["Service"]),
      Effect.provideService(ProjectionStore.ProjectionStoreV2, {
        getShellSnapshot: (input?: { location?: string }) =>
          Effect.sync(() => {
            snapshotReads++;
            return { threads: input?.location === "archive" ? [] : threads };
          }),
        getThreadWorktreePaths: () =>
          Effect.sync(() =>
            threads.flatMap((thread) =>
              thread.worktreePath === null
                ? []
                : [{ threadId: thread.id, worktreePath: thread.worktreePath }],
            ),
          ),
        getThreadShell: (threadId: ThreadId) =>
          Effect.sync(() => threads.find((thread) => thread.id === threadId) ?? null),
      } as unknown as ProjectionStore.ProjectionStoreV2["Service"]),
      Effect.provideService(ExecutionResources.ExecutionResources, ownership),
      Effect.provideService(ProviderSessionManager.ProviderSessionManagerV2, {
        isLive: (id: ProviderSessionId) => Effect.sync(() => sessionLive && id !== "released"),
      } as unknown as ProviderSessionManager.ProviderSessionManagerV2["Service"]),
      Effect.provideService(Orchestrator.OrchestratorV2, {
        streamDomainEvents: Stream.suspend(() => events),
        dispatch: (command: { type: string; threadId: string; runId?: string }) =>
          Effect.suspend(() => {
            if (command.threadId === unreadableChat)
              return Effect.fail(
                new Orchestrator.OrchestratorProjectionError({
                  threadId: ThreadId.make(command.threadId),
                }),
              );
            cancelledRuns.push(command);
            staleRuns = staleRuns.filter((run) => run.runId !== command.runId);
            return Effect.succeed({ storedEvents: [] });
          }),
      } as unknown as Orchestrator.OrchestratorV2["Service"]),
      Effect.provideService(SqlClient.SqlClient, ((
        strings: TemplateStringsArray,
        ...args: string[]
      ) => {
        if (
          strings.join("").includes("SELECT 1 FROM orchestration_v2_effect_outbox") &&
          args.some((id) => pendingCleanup.has(id))
        )
          return Effect.succeed([{ pending: true }]);
        return Effect.sync(() =>
          strings.join("").includes("AS sessionId")
            ? openSessionCwd === null
              ? []
              : [{ threadId: "thread-1", sessionId: "session-1" }]
            : strings
                  .join("")
                  .includes("(archived_at IS NOT NULL OR deleted_at IS NOT NULL) AS removed")
              ? threads.map((thread) => ({
                  threadId: thread.id,
                  removed: thread.archivedAt !== null || thread.deletedAt !== null,
                }))
              : strings.join("").includes("r.status = 'queued'")
                ? staleRuns
                : strings.join("").includes("AS pendingCleanup")
                  ? threads.map((thread) => ({
                      threadId: thread.id,
                      ownerPath: thread.worktreePath,
                      deleted: thread.deletedAt !== null,
                      pendingCleanup: false,
                    }))
                  : (openSessionCwd !== null || damagedSessions.length > 0) &&
                      strings.join("").includes("projection_provider_sessions")
                    ? [
                        ...damagedSessions,
                        {
                          provider_session_id: "session-1",
                          payload_json: JSON.stringify({
                            id: "session-1",
                            driver: "codex",
                            providerInstanceId: "codex",
                            status: "ready",
                            cwd: openSessionCwd ?? "/elsewhere",
                            model: null,
                            capabilities: CodexProviderCapabilitiesV2,
                            createdAt: "2026-06-01T12:00:00.000Z",
                            updatedAt: "2026-06-01T12:00:00.000Z",
                            lastError: null,
                          }),
                        },
                      ]
                    : strings.join("").includes('AS "worktreePath"')
                      ? strings.join("").includes("AS threadId")
                        ? threads
                            .filter((thread) => thread.worktreePath !== null)
                            .map((thread) => ({
                              worktreePath: thread.worktreePath,
                              threadId: thread.id,
                              title: thread.title,
                              archived: thread.archivedAt !== null,
                            }))
                        : [
                            ...threads.flatMap((thread) => thread.worktreePath ?? []),
                            ...storedWorktreePaths,
                          ].map((worktreePath) => ({ worktreePath }))
                      : strings.join("").includes('AS "workspaceRoot"') &&
                          strings.join("").includes("t.deleted_at IS NOT NULL")
                        ? deletedThreads.map((thread) => ({
                            payload_json: JSON.stringify(thread),
                            workspaceRoot: repo,
                          }))
                        : includeGitLeftovers && strings.join("").includes("workspace_root AS cwd")
                          ? [{ cwd: repo }]
                          : [],
        );
      }) as unknown as SqlClient.SqlClient),
      Effect.provideService(GitManager.GitManager, {
        invalidateStatus: () => Effect.void,
      } as unknown as GitManager.GitManager["Service"]),
      Effect.provideService(TerminalManager.TerminalManager, {
        subscribeMetadata: () => Effect.succeed(() => {}),
      } as unknown as TerminalManager.TerminalManager["Service"]),
      Effect.provideService(ServerActivation, Deferred.await(activated)),
    );
    return {
      service: Context.get(context, StorageCleanup.StorageCleanup),
      repo,
      replaceBeforeClean: () => {
        replaceBeforeClean = true;
      },
      writeAfterClean: () => {
        writeAfterClean = true;
      },
      writeAfterFailure: () => {
        writeAfterFailure = true;
      },
      editBeforeRemoval: () => {
        editBeforeRemoval = true;
      },
      fs,
      worktree,
      config: { ...config, worktreesDir },
      command,
      enableFiles: () => {
        settings = {
          ...settings,
          storageCleanup: {
            ...settings.storageCleanup,
            browserArtifactsAfterDays: 8,
            logsAfterDays: 8,
          },
        };
      },
      setSettings: (next: Partial<typeof settings>) => {
        settings = { ...settings, ...next };
      },
      setPolicy: (worktreeKeepWhen: WorktreeKeepWhen) => {
        settings = {
          ...settings,
          storageCleanup: { ...settings.storageCleanup, worktreeKeepWhen },
        };
      },
      disable: () => {
        settings = {
          ...settings,
          storageCleanup: {
            ...settings.storageCleanup,
            worktreeAfterDays: null,
            worktreeOnDelete: false,
          },
        };
      },
      setThreads: (next: typeof threads) => {
        threads = next;
      },
      pendingCleanup,
      setDeletedThreads: (next: typeof threads) => {
        deletedThreads = next;
      },
      setStoredWorktreePaths: (paths: string[]) => {
        storedWorktreePaths = paths;
      },
      setProjectRoots: (roots: string[]) => {
        projectRoots = roots;
      },
      setMonitorOwnsCwd: (owns: boolean, kind: "monitor" | "subagent" = "monitor") => {
        monitorOwnsCwd = owns;
        ownedKind = kind;
      },
      startMonitorBeforeRemoval: () => {
        monitorStartsBeforeRemoval = true;
      },
      setSessionLive: (live: boolean) => {
        sessionLive = live;
      },
      setOpenSessionCwd: (cwd: string | null) => {
        openSessionCwd = cwd;
      },
      setDamagedSessions: (payloads: string[], provider_session_id = "session-2") => {
        damagedSessions = payloads.map((payload_json) => ({ provider_session_id, payload_json }));
      },
      fullStatusCalls: () => fullStatusCalls,
      snapshotReads: () => snapshotReads,
      setStaleRuns: (runs: typeof staleRuns) => {
        staleRuns = runs;
      },
      setUnreadableChat: (threadId: string) => {
        unreadableChat = threadId;
      },
      cancelledRuns,
      /** Starts the hourly sweep and the subscription to `domainEvents`, which wait until now. */
      activate: (domainEvents: Stream.Stream<OrchestrationV2DomainEvent>) => {
        events = domainEvents;
        return Deferred.succeed(activated, undefined);
      },
    };
  });
/** The fixture, with the size walk of its worktree held until `resume` succeeds. */
const pausedMeasurementFixture = (storageCleanup?: StorageCleanupSettings) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const measuring = yield* Deferred.make<void>();
    const resume = yield* Deferred.make<void>();
    let measuredPath: string | undefined;
    const fixture = yield* cleanupFixture(storageCleanup).pipe(
      Effect.provideService(FileSystem.FileSystem, {
        ...fs,
        readDirectory: (directory, options) =>
          Effect.gen(function* () {
            if (directory === measuredPath) {
              yield* Deferred.succeed(measuring, undefined);
              yield* Deferred.await(resume);
            }
            return yield* fs.readDirectory(directory, options);
          }),
      }),
    );
    measuredPath = yield* fs.realPath(fixture.worktree);
    return { ...fixture, measuring, resume };
  });
const sessionUpdated = (
  index: number,
  status: OrchestrationV2ProviderSession["status"],
): OrchestrationV2DomainEvent => ({
  id: EventId.make(`event-${index}`),
  type: "provider-session.updated",
  threadId: ThreadId.make("thread-1"),
  occurredAt: at(0),
  payload: {
    id: ProviderSessionId.make(`session-${index}`),
    driver: ProviderDriverKind.make("codex"),
    providerInstanceId: ProviderInstanceId.make("codex"),
    status,
    cwd: "/elsewhere",
    model: null,
    capabilities: CodexProviderCapabilitiesV2,
    createdAt: at(0),
    updatedAt: at(0),
    lastError: null,
  },
});
const cleanupTestLayer = GitVcsDriver.layer.pipe(
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "storage-cleanup-" })),
  Layer.provideMerge(NodeServices.layer),
);
const runCleanupTest = <A, E>(
  effect: Effect.Effect<
    A,
    E,
    | Crypto.Crypto
    | FileSystem.FileSystem
    | ServerConfig.ServerConfig
    | GitVcsDriver.GitVcsDriver
    | Path.Path
    | Scope.Scope
  >,
) => effect.pipe(Effect.provide(cleanupTestLayer), Effect.scoped);

describe("owner-selected storage maintenance", () => {
  it.effect(
    "requires a preview and cancels only previewed stale queues while retaining their messages",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* cleanupFixture();
          fixture.setStaleRuns([{ threadId: "thread-1", runId: "old-run" }]);
          const denied = yield* fixture.service
            .maintain({ action: "cancel-stale-queued-runs" })
            .pipe(Effect.result);
          expect(denied._tag).toBe("Failure");
          expect(fixture.cancelledRuns).toEqual([]);
          const preview = yield* fixture.service.maintain({ action: "preview" });
          expect(preview.maintenance?.staleQueuedRunCount).toBe(1);
          fixture.setStaleRuns([
            { threadId: "thread-1", runId: "old-run" },
            { threadId: "thread-1", runId: "new-run" },
          ]);
          yield* fixture.service.maintain({
            action: "cancel-stale-queued-runs",
            previewId: preview.maintenance!.previewId,
          });
          expect(fixture.cancelledRuns).toEqual([
            expect.objectContaining({
              type: "queued-run.cancel",
              runId: "old-run",
              retainMessage: true,
            }),
          ]);
        }),
      ),
  );

  it.effect("one chat that cannot be read does not keep the stale queues of the others", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        fixture.setStaleRuns([
          { threadId: "damaged", runId: "stuck-run" },
          { threadId: "thread-1", runId: "old-run" },
        ]);
        fixture.setUnreadableChat("damaged");
        const preview = yield* fixture.service.maintain({ action: "preview" });
        const report = yield* fixture.service.maintain({
          action: "cancel-stale-queued-runs",
          previewId: preview.maintenance!.previewId,
        });
        expect(fixture.cancelledRuns).toMatchObject([{ runId: "old-run" }]);
        expect(report.maintenance?.message).toMatch(
          /^Cancelled 1 queued run\. .*1 could not be cancelled: The chat could not be read/,
        );
        expect(report.maintenance?.staleQueuedRunCount).toBe(1);
      }),
    ),
  );

  it.effect("skips stale queues whose runtime became live after preview", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        fixture.setStaleRuns([{ threadId: "thread-1", runId: "old-run" }]);
        const preview = yield* fixture.service.maintain({ action: "preview" });
        fixture.setOpenSessionCwd(fixture.worktree);
        yield* fixture.service.maintain({
          action: "cancel-stale-queued-runs",
          previewId: preview.maintenance!.previewId,
        });
        expect(fixture.cancelledRuns).toEqual([]);
      }),
    ),
  );

  it.effect(
    "previews archived worktrees with policies off and refuses uncommitted or unpushed changes",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* cleanupFixture(DEFAULT_SERVER_SETTINGS.storageCleanup);
          fixture.setThreads([
            shell({ branch: "feature", worktreePath: fixture.worktree, archivedAt: at(-DAY_MS) }),
          ]);
          let preview = yield* fixture.service.maintain({ action: "preview" });
          expect(preview.entries).toContainEqual(
            expect.objectContaining({
              threadTitle: "Archived: Thread",
              reason: expect.stringContaining("not been pushed"),
              removable: false,
            }),
          );
          yield* fixture.fs.writeFileString(`${fixture.worktree}/tracked.txt`, "unsaved\n");
          preview = yield* fixture.service.maintain({ action: "preview" });
          expect(preview.entries).toContainEqual(
            expect.objectContaining({
              path: fixture.worktree,
              reason: expect.stringContaining("uncommitted"),
              removable: false,
            }),
          );
          const removed = yield* fixture.service
            .maintain({
              action: "remove-worktree",
              path: fixture.worktree,
              previewId: preview.maintenance!.previewId,
            })
            .pipe(Effect.result);
          expect(removed._tag).toBe("Failure");
          expect(yield* fixture.fs.readFileString(`${fixture.worktree}/tracked.txt`)).toBe(
            "unsaved\n",
          );
        }),
      ),
  );

  it.effect(
    "daily snapshot cleanup recovers from a year-long clock correction and ignores small ones",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          yield* TestClock.setTime(NOW_MS + 365 * DAY_MS);
          const fixture = yield* cleanupFixture(DEFAULT_SERVER_SETTINGS.storageCleanup, true);
          yield* fixture.service.runNow;
          const index =
            fixture.repo + "/.git/t3-checkpoint-index-64db055a-52ec-4cb7-980f-f271ad7c0549";
          yield* fixture.fs.writeFileString(index, "scratch");
          yield* fixture.fs.utimes(index, 1, 1);
          yield* TestClock.setTime(NOW_MS + 365 * DAY_MS - 60_000);
          yield* fixture.service.runNow;
          expect(yield* fixture.fs.exists(index)).toBe(true);
          yield* TestClock.setTime(NOW_MS);
          yield* fixture.service.runNow;
          expect(yield* fixture.fs.exists(index)).toBe(false);
        }),
      ),
  );

  it.effect("an automatic clean-up does not take the review away from under its reader", () =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture();
        fixture.setMonitorOwnsCwd(true);
        const review = yield* fixture.service.maintain({ action: "preview" });
        yield* fixture.activate(Stream.empty);
        yield* Effect.yieldNow;
        yield* fixture.service.drain;
        expect(fixture.snapshotReads()).toBe(1);
        expect(yield* fixture.service.latestReport).toEqual(review);
        // Once its buttons no longer work, the page shows the last run again.
        yield* TestClock.adjust("1 hour");
        yield* Effect.yieldNow;
        yield* fixture.service.drain;
        expect(yield* fixture.service.latestReport).toMatchObject({ trigger: "automatic" });
      }),
    ),
  );

  it.effect("an agent process that ends only clears its own scratch folder", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const ends = yield* Queue.unbounded<void>();
        const swept = yield* Queue.unbounded<void>();
        // No worktree rule is on.
        const fixture = yield* cleanupFixture(DEFAULT_SERVER_SETTINGS.storageCleanup).pipe(
          Effect.provideService(ChatTemp.ChatTemp, {
            environment: (input) => Effect.succeed(input.environment),
            released: Stream.fromQueue(ends),
            sweep: () => Queue.offer(swept, undefined).pipe(Effect.asVoid),
          }),
        );
        // The first sweep after a start looks at everything.
        const stopped = yield* Deferred.make<void>();
        yield* fixture.activate(
          Stream.fromEffect(Deferred.await(stopped)).pipe(
            Stream.map(() => sessionUpdated(1, "stopped")),
          ),
        );
        yield* Queue.take(swept);
        yield* fixture.service.drain;
        const first = yield* fixture.service.latestReport;
        expect(first).not.toBeNull();
        yield* Queue.offer(ends, undefined);
        yield* Queue.take(swept);
        yield* Deferred.succeed(stopped, undefined);
        yield* Queue.take(swept);
        yield* fixture.service.drain;
        expect(yield* fixture.service.latestReport).toBe(first);
      }),
    ),
  );

  it.effect("still reviews the storage when one chat's folder cannot be looked at", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture(DEFAULT_SERVER_SETTINGS.storageCleanup);
        fixture.setThreads([
          shell({
            id: ThreadId.make("unreachable"),
            branch: "feature",
            // Below a file: the answer is an error, as on a drive that is not allowed or not there.
            worktreePath: `${fixture.repo}/tracked.txt/worktree`,
          }),
          shell({ branch: "feature", worktreePath: fixture.worktree }),
        ]);
        const preview = yield* fixture.service.maintain({ action: "preview" });
        expect(preview.entries.map((entry) => entry.path)).toEqual([fixture.worktree]);
      }),
    ),
  );

  it.effect("a file that appears just before a reviewed worktree is removed is not lost", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const git = yield* GitVcsDriver.GitVcsDriver;
        let late: Effect.Effect<void> = Effect.void;
        const fixture = yield* cleanupFixture(DEFAULT_SERVER_SETTINGS.storageCleanup).pipe(
          Effect.provideService(GitVcsDriver.GitVcsDriver, {
            ...git,
            execute: (input) =>
              (input.args.includes("remove") ? late : Effect.void).pipe(
                Effect.andThen(git.execute(input)),
              ),
          }),
        );
        const remote = yield* fixture.fs.makeTempDirectoryScoped({ prefix: "storage-remote-" });
        yield* fixture.command(remote, ["init", "--bare"]);
        yield* fixture.command(fixture.repo, ["remote", "add", "origin", remote]);
        yield* fixture.command(fixture.worktree, ["push", "origin", "feature"]);
        // Many people have this in their own Git settings, for the speed of large repositories.
        yield* fixture.command(fixture.repo, ["config", "status.showUntrackedFiles", "no"]);
        const preview = yield* fixture.service.maintain({ action: "preview" });
        expect(preview.entries).toContainEqual(
          expect.objectContaining({ path: fixture.worktree, removable: true }),
        );
        late = fixture.fs
          .writeFileString(`${fixture.worktree}/notes.md`, "written just now\n")
          .pipe(Effect.orDie);
        const removed = yield* fixture.service
          .maintain({
            action: "remove-worktree",
            path: fixture.worktree,
            previewId: preview.maintenance!.previewId,
          })
          .pipe(Effect.result);
        expect(removed._tag).toBe("Failure");
        expect(yield* fixture.fs.readFileString(`${fixture.worktree}/notes.md`)).toBe(
          "written just now\n",
        );
      }),
    ),
  );

  it.effect("a path protected after Review storage prevents removal even under node_modules", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture(DEFAULT_SERVER_SETTINGS.storageCleanup);
        const remote = yield* fixture.fs.makeTempDirectoryScoped();
        yield* fixture.command(remote, ["init", "--bare"]);
        yield* fixture.command(fixture.repo, ["remote", "add", "origin", remote]);
        yield* fixture.command(fixture.worktree, ["push", "origin", "feature"]);
        const file = `${fixture.worktree}/node_modules/local.db`;
        yield* fixture.fs.makeDirectory(`${fixture.worktree}/node_modules`);
        yield* fixture.fs.writeFileString(file, "keep");
        const preview = yield* fixture.service.maintain({ action: "preview" });
        expect(preview.entries).toContainEqual(
          expect.objectContaining({ path: fixture.worktree, removable: true }),
        );
        fixture.setSettings({
          storageCleanup: {
            ...DEFAULT_SERVER_SETTINGS.storageCleanup,
            keptPaths: "node_modules/local.db",
          },
        });
        const result = yield* fixture.service
          .maintain({
            action: "remove-worktree",
            path: fixture.worktree,
            previewId: preview.maintenance!.previewId,
          })
          .pipe(Effect.result);
        expect(result._tag).toBe("Failure");
        expect(yield* fixture.fs.readFileString(file)).toBe("keep");
      }),
    ),
  );

  it.effect("removes a previewed clean pushed orphan and rechecks edits made after preview", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture(DEFAULT_SERVER_SETTINGS.storageCleanup);
        const remote = yield* fixture.fs.makeTempDirectoryScoped({ prefix: "storage-remote-" });
        yield* fixture.command(remote, ["init", "--bare"]);
        yield* fixture.command(fixture.repo, ["remote", "add", "origin", remote]);
        yield* fixture.command(fixture.worktree, ["push", "origin", "feature"]);
        fixture.setThreads([]);
        fixture.setStoredWorktreePaths([]);
        yield* TestClock.setTime(NOW_MS);
        yield* fixture.fs.utimes(fixture.worktree, 1, 1);
        let preview = yield* fixture.service.maintain({ action: "preview" });
        expect(preview.entries).toContainEqual(
          expect.objectContaining({ path: fixture.worktree, removable: true }),
        );
        yield* fixture.fs.writeFileString(`${fixture.worktree}/tracked.txt`, "late edit\n");
        const refused = yield* fixture.service
          .maintain({
            action: "remove-worktree",
            path: fixture.worktree,
            previewId: preview.maintenance!.previewId,
          })
          .pipe(Effect.result);
        expect(refused._tag).toBe("Failure");
        yield* fixture.command(fixture.worktree, ["checkout", "--", "tracked.txt"]);
        yield* fixture.fs.utimes(fixture.worktree, 1, 1);
        preview = yield* fixture.service.maintain({ action: "preview" });
        expect(preview.entries).toContainEqual(
          expect.objectContaining({ path: fixture.worktree, removable: true }),
        );
        // Git shortens the branch to "heads/feature" from here on; it is still the same branch.
        yield* fixture.command(fixture.repo, ["tag", "feature", "main"]);
        yield* fixture.service.maintain({
          action: "remove-worktree",
          path: fixture.worktree,
          previewId: preview.maintenance!.previewId,
        });
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(false);
        expect(
          (yield* fixture.command(fixture.repo, ["branch", "--list", "feature"])).stdout,
        ).toContain("feature");
      }),
    ),
  );

  it.effect(
    "keeps a reviewed worktree with a paused Git operation or a nested worktree under node_modules",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* cleanupFixture(DEFAULT_SERVER_SETTINGS.storageCleanup);
          const remote = yield* fixture.fs.makeTempDirectoryScoped({ prefix: "storage-remote-" });
          yield* fixture.command(remote, ["init", "--bare"]);
          yield* fixture.command(fixture.repo, ["remote", "add", "origin", remote]);
          yield* fixture.command(fixture.worktree, ["push", "origin", "feature"]);

          const rebaseDir = (yield* fixture.command(fixture.worktree, [
            "rev-parse",
            "--git-path",
            "rebase-merge",
          ])).stdout.trim();
          yield* fixture.fs.makeDirectory(rebaseDir);
          const pausedPreview = yield* fixture.service.maintain({ action: "preview" });
          expect(pausedPreview.entries).toContainEqual(
            expect.objectContaining({ path: fixture.worktree, removable: false }),
          );
          yield* fixture.fs.remove(rebaseDir, { recursive: true });

          const inner = `${fixture.worktree}/node_modules/agent-1`;
          yield* fixture.fs.makeDirectory(`${fixture.worktree}/node_modules`, { recursive: true });
          yield* fixture.command(fixture.worktree, ["worktree", "add", "-b", "agent-1", inner]);
          yield* fixture.fs.writeFileString(`${inner}/draft.txt`, "subagent work\n");
          const nestedPreview = yield* fixture.service.maintain({ action: "preview" });
          expect(nestedPreview.entries).toContainEqual(
            expect.objectContaining({ path: fixture.worktree, removable: false }),
          );
          expect(yield* fixture.fs.readFileString(`${inner}/draft.txt`)).toBe("subagent work\n");
        }),
      ),
  );
});

describe("subagent worktree ownership", () => {
  it.live.each(["deleted", "idle", "preview"] as const)(
    "protects a checkout containing another chat's folder (%s)",
    (scenario) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* cleanupFixture();
          const { fs, worktree, service } = fixture;
          const folder = worktree + "/packages/app";
          yield* fs.makeDirectory(folder, { recursive: true });
          const owner = shell({ branch: "feature", worktreePath: worktree });
          const nested = shell({
            id: ThreadId.make("nested-chat"),
            worktreePath: folder,
            updatedAt: at(0),
          });
          if (scenario === "deleted") {
            fixture.setDeletedThreads([{ ...owner, deletedAt: at(0) }]);
            fixture.setThreads([nested]);
          } else fixture.setThreads([owner, nested]);
          if (scenario === "preview") {
            const preview = yield* service.maintain({ action: "preview" });
            expect(preview.entries.find((entry) => entry.path === worktree)).toMatchObject({
              removable: false,
              reason: expect.stringContaining("nother chat"),
            });
          } else {
            const report = yield* service.runNow;
            expect(yield* fs.exists(worktree)).toBe(true);
            expect(report.entries.find((entry) => entry.path === worktree)).toMatchObject({
              outcome: "kept",
              reason: expect.stringContaining("nother chat"),
            });
          }
        }),
      ),
  );

  it.live.each(["checkout", "nested", "missing leaf", "retargeted"] as const)(
    "rechecks chats attached through an alias while measuring a checkout (%s)",
    (location) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* pausedMeasurementFixture();
          const { fs, worktree, service } = fixture;
          const alias = fixture.repo + "/linked";
          const moved = location === "retargeted";
          yield* fs.symlink(moved ? fixture.repo : worktree, alias);
          if (location === "nested") yield* fs.makeDirectory(worktree + "/pkg");
          const owner = shell({ branch: "feature", worktreePath: worktree });
          const other = shell({
            id: ThreadId.make("alias-chat"),
            worktreePath: location === "checkout" ? alias : alias + "/pkg",
          });
          fixture.setThreads(moved ? [owner, other] : [owner]);
          const sweep = yield* service.runNow.pipe(Effect.forkChild);
          yield* Deferred.await(fixture.measuring);
          if (moved) {
            yield* fs.remove(alias);
            yield* fs.symlink(worktree, alias);
          } else fixture.setThreads([owner, other]);
          yield* Deferred.succeed(fixture.resume, undefined);
          const report = yield* Fiber.join(sweep);
          expect(yield* fs.exists(worktree)).toBe(true);
          expect(report.entries[0]).toMatchObject({
            outcome: "kept",
            reason: expect.stringContaining("nother chat"),
          });
          if (location !== "checkout") {
            const preview = yield* service.maintain({ action: "preview" });
            expect(preview.entries.find((entry) => entry.path === worktree)).toMatchObject({
              removable: false,
              reason: expect.stringContaining("nother chat"),
            });
          }
        }),
      ),
  );

  it.live("protects a linked project under a checkout whose parent has an alias", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        const { fs, worktree, service } = fixture;
        const path = yield* Path.Path;
        const alias = fixture.repo + "/linked-root";
        yield* fs.symlink(path.dirname(worktree), alias);
        const stored = path.join(alias, path.basename(worktree));
        yield* fs.makeDirectory(worktree + "/project");
        fixture.setThreads([shell({ branch: "feature", worktreePath: stored })]);
        fixture.setProjectRoots([fixture.repo, worktree + "/project"]);
        const report = yield* service.runNow;
        expect(yield* fs.exists(worktree)).toBe(true);
        expect(report.entries[0]).toMatchObject({
          outcome: "kept",
          reason: "A project is inside it",
        });
      }),
    ),
  );

  it.live("holds the canonical checkout lease Git mutations take under a linked parent", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* pausedMeasurementFixture();
        const path = yield* Path.Path;
        const alias = fixture.repo + "/linked-root";
        yield* fixture.fs.symlink(path.dirname(fixture.worktree), alias);
        fixture.setThreads([
          shell({ branch: "feature", worktreePath: path.join(alias, "feature") }),
        ]);
        fixture.setStoredWorktreePaths([]);
        const cleanup = yield* fixture.service.runNow.pipe(Effect.forkChild);
        yield* Deferred.await(fixture.measuring);
        // GitWorkflowService leases the canonical path for checkout, commit and branch switches.
        let mutated = false;
        const mutation = yield* withWorkspaceLease(
          fixture.worktree,
          Effect.sync(() => {
            mutated = true;
          }),
        ).pipe(Effect.forkChild({ startImmediately: true }));
        expect(mutated).toBe(false);
        yield* Deferred.succeed(fixture.resume, undefined);
        expect((yield* Fiber.join(cleanup)).entries[0]).toMatchObject({ outcome: "removed" });
        yield* Fiber.join(mutation);
        expect(mutated).toBe(true);
      }),
    ),
  );

  it.live(
    "releases a deleted chat's checkout to the pool without claiming the retained bytes",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          const received: string[] = [];
          const fixture = yield* cleanupFixture().pipe(
            Effect.provideService(WarmWorktreePool.WarmWorktreePool, {
              claim: () => Effect.succeed(null),
              noteWorktreeStart: () => Effect.void,
              reserveForegroundSetup: Effect.void,
              recycle: (input) =>
                Effect.sync(() => {
                  received.push(input.path);
                  expect(input.expectedHead).toMatch(/^[0-9a-f]{40}$/);
                  return "recycled" as const;
                }),
            }),
          );
          fixture.setThreads([]);
          fixture.setDeletedThreads([
            shell({ worktreePath: fixture.worktree, branch: "feature", deletedAt: at(0) }),
          ]);
          const report = yield* fixture.service.runNow;
          expect(received).toEqual([fixture.worktree]);
          expect(report.entries[0]).toMatchObject({ outcome: "removed", bytes: null });
          expect(report.bytesFreed).toBe(0);
          expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
        }),
      ),
  );

  it.live("does not recycle a deleted chat's checkout after a kept-path rule is added", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const received: string[] = [];
        const git = yield* GitVcsDriver.GitVcsDriver;
        let addRule: (() => void) | undefined;
        const fixture = yield* cleanupFixture().pipe(
          Effect.provideService(GitVcsDriver.GitVcsDriver, {
            ...git,
            resolveCommit: (input) => {
              addRule?.();
              addRule = undefined;
              return git.resolveCommit(input);
            },
          }),
          Effect.provideService(WarmWorktreePool.WarmWorktreePool, {
            claim: () => Effect.succeed(null),
            noteWorktreeStart: () => Effect.void,
            reserveForegroundSetup: Effect.void,
            recycle: (input) =>
              Effect.sync(() => {
                received.push(input.path);
                return "recycled" as const;
              }),
          }),
        );
        yield* fixture.fs.writeFileString(`${fixture.repo}/.git/info/exclude`, ".env\n");
        yield* fixture.fs.writeFileString(`${fixture.worktree}/.env`, "secret\n");
        fixture.setThreads([]);
        fixture.setDeletedThreads([
          shell({ worktreePath: fixture.worktree, branch: "feature", deletedAt: at(0) }),
        ]);
        addRule = () =>
          fixture.setSettings({
            storageCleanup: {
              ...DEFAULT_SERVER_SETTINGS.storageCleanup,
              worktreeOnDelete: true,
              keptPaths: ".env",
            },
          });
        const report = yield* fixture.service.runNow;
        expect(received).toEqual([]);
        expect(report.entries[0]).toMatchObject({
          outcome: "kept",
          reason: "Contains a kept file",
        });
      }),
    ),
  );
  it.effect.each([
    "idle",
    "grandchild",
    "null-branch",
    "stale-branch",
    "isolated-owner",
    "fork-owner",
    "missing-parent",
    "cycle",
    "two-tops",
    "wrong-root",
    "running",
    "pending",
    "queued-follow-up",
    "pending-question",
    "active-follow-up",
    "unrelated",
    "fork",
    "recent-activity",
    "recent-inactive",
    "recent-grace",
    "recent-settle",
    "child-settled-now",
    "child-settled-only",
  ] as const)("checks the whole owner group (%s)", (scenario) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture();
      fixture.setSettings({
        storageCleanup: {
          ...DEFAULT_SERVER_SETTINGS.storageCleanup,
          worktreeSettledAfterDays: scenario === "recent-inactive" ? null : 8,
          worktreeAfterDays: scenario === "recent-inactive" ? 8 : null,
        },
      });
      const root = shell({
        branch: "feature",
        worktreePath: fixture.worktree,
        settledAt: scenario === "child-settled-only" ? null : at(-20 * DAY_MS),
        ...(scenario === "isolated-owner" || scenario === "fork-owner"
          ? {
              lineage: {
                parentThreadId: ThreadId.make("ancestor"),
                rootThreadId: ThreadId.make("ancestor"),
                relationshipToParent:
                  scenario === "fork-owner" ? ("fork" as const) : ("subagent" as const),
              },
            }
          : {}),
      });
      const child = shell({
        id: ThreadId.make("child"),
        branch:
          scenario === "null-branch"
            ? null
            : scenario === "stale-branch"
              ? "t3/15a6e5ae"
              : "feature",
        worktreePath: fixture.worktree,
        lineage: {
          parentThreadId:
            scenario === "missing-parent"
              ? ThreadId.make("missing")
              : scenario === "cycle"
                ? ThreadId.make("child")
                : scenario === "two-tops"
                  ? null
                  : root.id,
          rootThreadId:
            scenario === "wrong-root" ? ThreadId.make("other-root") : root.lineage.rootThreadId,
          relationshipToParent:
            scenario === "fork" ? "fork" : scenario === "unrelated" ? null : "subagent",
        },
        status: scenario === "running" ? "running" : "completed",
        activeRunId: scenario === "active-follow-up" ? RunId.make("follow-up") : null,
        latestUserMessageAt: scenario === "queued-follow-up" ? at(-1_000) : null,
        pendingRuntimeRequest:
          scenario === "pending-question"
            ? { id: RuntimeRequestId.make("child-question"), kind: "command", createdAt: at(0) }
            : null,
        pendingBackgroundTasks: scenario === "pending" ? [{ taskId: "task", kind: "command" }] : [],
        latestRunCompletedAt:
          scenario === "recent-activity" || scenario === "recent-inactive"
            ? at(-2 * DAY_MS)
            : scenario === "recent-grace"
              ? at(-30_000)
              : null,
        settledAt: scenario === "child-settled-only" ? at(-20 * DAY_MS) : null,
      });
      const grandchild = {
        ...child,
        id: ThreadId.make("grandchild"),
        lineage: { ...child.lineage, parentThreadId: child.id },
      };
      // The worktree owner can follow its children in the snapshot.
      fixture.setThreads(
        scenario === "grandchild"
          ? [grandchild, child, root]
          : scenario === "isolated-owner" || scenario === "fork-owner"
            ? [child, root, shell({ id: ThreadId.make("ancestor") })]
            : [child, root],
      );
      if (scenario === "recent-settle" || scenario === "child-settled-now")
        fixture.setThreads([
          {
            ...child,
            settledAt: scenario === "recent-settle" ? at(0) : at(-20 * DAY_MS),
            updatedAt: at(0),
          },
          root,
        ]);
      const report = yield* fixture.service.runNow;
      const removed = ["idle", "grandchild", "isolated-owner", "fork-owner"].includes(scenario);
      const shared = [
        "unrelated",
        "fork",
        "missing-parent",
        "cycle",
        "two-tops",
        "wrong-root",
      ].includes(scenario);
      expect(yield* fixture.fs.exists(fixture.worktree)).toBe(!removed);
      expect(report.entries[0]).toMatchObject({
        threadId: shared ? child.id : root.id,
        outcome: removed ? "removed" : "kept",
        reason: removed
          ? "Settled for 20 days"
          : [
                "running",
                "pending",
                "queued-follow-up",
                "pending-question",
                "active-follow-up",
              ].includes(scenario)
            ? "Its chat is still working or has work waiting"
            : shared
              ? "Shared by 2 chats"
              : scenario === "null-branch" || scenario === "stale-branch"
                ? "A subagent's chat is on another branch"
                : scenario === "recent-activity"
                  ? "Settled for 2 of 8 days"
                  : scenario === "recent-inactive"
                    ? "Inactive for 2 of 8 days"
                    : ["recent-grace", "recent-settle", "child-settled-now"].includes(scenario)
                      ? "Settled moments ago"
                      : "Not settled",
      });
    }).pipe(Effect.provide(cleanupTestLayer), Effect.scoped),
  );

  it.live.each([
    "running",
    "pending",
    "queued-follow-up",
    "pending-question",
    "active-follow-up",
    "activity",
    "unrelated",
    "settled",
    "resettled",
    "null-branch",
    "stale-branch",
  ] as const)("cancels removal when a child changes during measurement (%s)", (change) =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* pausedMeasurementFixture();
        const root = shell({ branch: "feature", worktreePath: fixture.worktree });
        const child = {
          ...root,
          id: ThreadId.make("child"),
          settledAt: change === "resettled" ? at(-20 * DAY_MS) : null,
          lineage: {
            parentThreadId: root.id,
            rootThreadId: root.id,
            relationshipToParent: "subagent" as const,
          },
        };
        fixture.setThreads([child, root]);
        const run = yield* fixture.service.runNow.pipe(Effect.forkChild);
        yield* Deferred.await(fixture.measuring);
        fixture.setThreads([
          root,
          {
            ...child,
            branch:
              change === "null-branch"
                ? null
                : change === "stale-branch"
                  ? "t3/15a6e5ae"
                  : child.branch,
            settledAt: change === "settled" ? at(-20 * DAY_MS) : child.settledAt,
            updatedAt: change === "settled" || change === "resettled" ? at(0) : child.updatedAt,
            status: change === "running" ? "running" : "idle",
            activeRunId: change === "active-follow-up" ? RunId.make("follow-up") : null,
            latestUserMessageAt: change === "queued-follow-up" ? at(-1_000) : null,
            pendingRuntimeRequest:
              change === "pending-question"
                ? { id: RuntimeRequestId.make("child-question"), kind: "command", createdAt: at(0) }
                : null,
            pendingBackgroundTasks:
              change === "pending" ? [{ taskId: "task", kind: "command" }] : [],
            latestRunCompletedAt: change === "activity" ? at(-DAY_MS) : null,
          },
          ...(change === "unrelated" ? [shell({ ...root, id: ThreadId.make("other") })] : []),
        ]);
        yield* Deferred.succeed(fixture.resume, undefined);
        expect((yield* Fiber.join(run)).entries[0]).toMatchObject({
          outcome: "kept",
          reason: "Its chat was just used or changed",
        });
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
      }),
    ),
  );
});

describe("orphan worktree reports", () => {
  it.live("keeps spares out of storage review until the pool publishes them", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        fixture.setThreads([]);
        const directory = `${fixture.config.worktreesDir}/${WARM_WORKTREES_DIRECTORY}`;
        const checkout = `${directory}/spare`;
        const marker = `${directory}/${warmWorktreeRecordName("spare")}`;
        yield* fixture.fs.makeDirectory(directory, { recursive: true });
        yield* fixture.fs.writeFileString(marker, "{}");
        yield* fixture.command(fixture.repo, ["worktree", "add", "--detach", checkout]);
        yield* fixture.fs.utimes(checkout, 1, 1);
        expect((yield* fixture.service.runNow).entries).toEqual([]);
        yield* fixture.fs.remove(marker);
        expect((yield* fixture.service.runNow).entries).toEqual([
          expect.objectContaining({ path: checkout, reason: "No chat uses this worktree" }),
        ]);
      }),
    ),
  );

  it.live("keeps unclaimed spares and the pool's own files out of storage review", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        fixture.setThreads([]);
        const worktreesDir = yield* fixture.fs.realPath(fixture.config.worktreesDir);
        const poolDir = `${worktreesDir}/${WARM_WORKTREES_DIRECTORY}`;
        const checkout = `${worktreesDir}/repo/t3-11111111-1111-4111-8111-111111111111`;
        const path = yield* Path.Path;
        const marker = `${poolDir}/${recycledWorktreeRecordName(checkout, worktreesDir, path)}`;
        yield* fixture.fs.makeDirectory(`${poolDir}/owner.lock`, { recursive: true });
        yield* fixture.fs.writeFileString(`${poolDir}/recent.json`, "[]");
        yield* fixture.fs.writeFileString(marker, "{}");
        yield* fixture.command(fixture.repo, ["worktree", "add", "--detach", checkout]);
        for (const stale of [checkout, `${worktreesDir}/repo`, `${poolDir}/owner.lock`, poolDir])
          yield* fixture.fs.utimes(stale, 1, 1);
        expect((yield* fixture.service.runNow).entries).toEqual([]);
        // A published claim drops the record; the checkout is then an ordinary worktree.
        yield* fixture.fs.remove(marker);
        expect((yield* fixture.service.runNow).entries).toEqual([
          expect.objectContaining({ path: checkout, reason: "No chat uses this worktree" }),
        ]);
      }),
    ),
  );

  it.live("keeps orphan results visible when thread results fill the report", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        fixture.setThreads(
          Array.from({ length: 205 }, (_, index) =>
            shell({
              id: ThreadId.make(`busy-${index}`),
              branch: "busy",
              worktreePath: `${fixture.config.worktreesDir}/busy-${index}`,
              status: "running",
            }),
          ),
        );
        for (let index = 0; index < 205; index++) {
          yield* fixture.fs.makeDirectory(`${fixture.config.worktreesDir}/busy-${index}`);
        }
        const orphans = ["one", "two"].map(
          (name) => `${fixture.config.worktreesDir}/repository/${name}`,
        );
        for (const orphan of orphans) {
          yield* fixture.fs.makeDirectory(orphan, { recursive: true });
          yield* fixture.fs.utimes(orphan, 1, 1);
        }
        const report = yield* fixture.service.runNow;
        expect(report.entries).toHaveLength(200);
        expect(
          report.entries
            .slice(0, 2)
            .map((entry) => entry.path)
            .sort(),
        ).toEqual(orphans);
        expect(report.counts).toEqual({ removed: 0, kept: 207, failed: 0 });
        expect(report.omittedCount).toBe(7);
      }),
    ),
  );

  it.live.each(["canonical", "win32", "linux"] as const)(
    "skips an ancestor of a referenced thread worktree (%s)",
    (platform) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* cleanupFixture().pipe(
            Effect.provideService(HostProcess.Platform, platform === "win32" ? "win32" : "linux"),
          );
          fixture.setThreads([]);
          const ancestor = `${fixture.config.worktreesDir}/repository/stack`;
          const worktree = `${ancestor}/feature`;
          yield* fixture.command(fixture.repo, ["worktree", "add", "-b", "nested", worktree]);
          const alias = `${fixture.repo}/alias`;
          if (platform === "canonical") yield* fixture.fs.symlink(worktree, alias);
          fixture.setStoredWorktreePaths([
            platform === "canonical"
              ? alias
              : platform === "win32"
                ? worktree.toUpperCase()
                : worktree,
          ]);
          yield* fixture.fs.utimes(ancestor, 1, 1);
          expect((yield* fixture.service.runNow).entries).toEqual([]);
          expect(yield* fixture.fs.exists(worktree)).toBe(true);
        }),
      ),
  );

  it.live("waits an hour before reporting a folder without a thread row", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        fixture.setThreads([]);
        const folder = `${fixture.config.worktreesDir}/review-guide-123/checkout`;
        yield* fixture.command(fixture.repo, ["worktree", "add", "-b", "review", folder]);
        expect((yield* fixture.service.runNow).entries).toEqual([]);
        yield* fixture.fs.utimes(folder, 1, 1);
        expect((yield* fixture.service.runNow).entries).toEqual([
          expect.objectContaining({
            path: folder,
            outcome: "kept",
            reason: "No chat uses this worktree",
          }),
        ]);
        expect(yield* fixture.fs.exists(`${folder}/tracked.txt`)).toBe(true);
      }),
    ),
  );

  it.live("continues reporting when a project root cannot be probed", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        fixture.setThreads([]);
        const loop = `${fixture.repo}/loop`;
        yield* fixture.fs.symlink(loop, loop);
        fixture.setProjectRoots([fixture.repo, loop]);
        const orphan = `${fixture.config.worktreesDir}/repository/orphan`;
        yield* fixture.fs.makeDirectory(orphan, { recursive: true });
        yield* fixture.fs.utimes(orphan, 1, 1);
        expect((yield* fixture.service.runNow).entries).toEqual([
          expect.objectContaining({ path: orphan, outcome: "kept", bytes: 0 }),
        ]);
      }),
    ),
  );

  it.effect.each(["walk-timeout", "sweep-budget"] as const)(
    "caches walk timeouts and retries budget-cut orphan sizes (%s)",
    (limit) =>
      runCleanupTest(
        Effect.gen(function* () {
          yield* TestClock.setTime(NOW_MS);
          const fs = yield* FileSystem.FileSystem;
          const measuring = yield* Deferred.make<void>();
          let orphan = "";
          let walks = 0;
          const fixture = yield* cleanupFixture().pipe(
            Effect.provideService(FileSystem.FileSystem, {
              ...fs,
              readDirectory: (directory, options) =>
                Effect.gen(function* () {
                  if (directory.endsWith("/repository") && walks === 0)
                    yield* TestClock.adjust("1 second");
                  if (directory === orphan) {
                    walks++;
                    if (limit === "walk-timeout" || walks === 1) {
                      yield* Deferred.succeed(measuring, undefined);
                      return yield* Effect.never;
                    }
                  }
                  return (yield* fs.readDirectory(directory, options)).sort();
                }),
            }),
          );
          fixture.setThreads([]);
          orphan = `${fixture.config.worktreesDir}/repository/orphan`;
          yield* fs.makeDirectory(orphan, { recursive: true });
          yield* fs.writeFileString(`${orphan}/file`, "x");
          yield* fs.utimes(orphan, 1, 1);
          const later = `${fixture.config.worktreesDir}/repository/z-later`;
          yield* fs.makeDirectory(later);
          yield* fs.utimes(later, 1, 1);
          if (limit === "sweep-budget") {
            const first = `${fixture.config.worktreesDir}/repository/a-first`;
            yield* fs.makeDirectory(first);
            yield* fs.utimes(first, 1, 1);
          }
          const orphanEntry = (report: StorageCleanupReport) =>
            report.entries.find((entry) => entry.path === orphan);
          const sweep = yield* fixture.service.runNow.pipe(Effect.forkChild);
          yield* Deferred.await(measuring);
          yield* TestClock.adjust(limit === "walk-timeout" ? "30 seconds" : "29 seconds");
          const firstReport = yield* Fiber.join(sweep);
          expect(orphanEntry(firstReport)?.bytes).toBeNull();
          expect(firstReport.entries.find((entry) => entry.path === later)?.bytes).toBeNull();
          const nextReport = yield* fixture.service.runNow;
          expect(orphanEntry(nextReport)?.bytes).toBe(limit === "walk-timeout" ? null : 1);
          expect(nextReport.entries.find((entry) => entry.path === later)?.bytes).toBe(0);
          yield* fs.writeFileString(`${orphan}/file`, "changed");
          expect(orphanEntry(yield* fixture.service.runNow)?.bytes).toBe(
            limit === "walk-timeout" ? null : 1,
          );
          expect(walks).toBe(limit === "walk-timeout" ? 1 : 2);
          if (limit === "walk-timeout") return;
          fixture.setStoredWorktreePaths([orphan]);
          expect(orphanEntry(yield* fixture.service.runNow)).toBeUndefined();
          fixture.setStoredWorktreePaths([]);
          expect(orphanEntry(yield* fixture.service.runNow)?.bytes).toBe(7);
          expect(walks).toBe(3);
        }),
      ),
  );

  it.live.each(["nested", "direct"] as const)(
    "reports a linked orphan's size without removing its files (%s)",
    (location) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* cleanupFixture();
          fixture.setThreads([]);
          const orphan = `${fixture.config.worktreesDir}/${location === "nested" ? "repository/" : ""}orphan`;
          yield* fixture.command(fixture.repo, ["worktree", "add", "-b", "orphan", orphan]);
          const sizes = yield* Effect.forEach(yield* fixture.fs.readDirectory(orphan), (name) =>
            fixture.fs.stat(`${orphan}/${name}`).pipe(Effect.map((stat) => Number(stat.size))),
          );
          const outside = yield* fixture.fs.makeTempDirectoryScoped();
          yield* fixture.fs.writeFileString(`${outside}/external`, "outside data");
          yield* fixture.fs.symlink(outside, `${orphan}/linked-directory`);
          yield* fixture.fs.symlink(`${outside}/missing`, `${orphan}/dangling-link`);
          yield* fixture.fs.utimes(orphan, 1, 1);
          const report = yield* fixture.service.runNow;
          expect(report.entries).toEqual([
            {
              kind: "worktree",
              outcome: "kept",
              reason: "No chat uses this worktree",
              path: orphan,
              threadId: null,
              threadTitle: null,
              bytes: sizes.reduce((sum, size) => sum + size, 0),
              files: null,
            },
          ]);
          expect(report.bytesFreed).toBe(0);
          expect(yield* fixture.fs.readFileString(`${orphan}/tracked.txt`)).toBe("original\n");
          expect(yield* fixture.fs.readFileString(`${outside}/external`)).toBe("outside data");
          expect(
            (yield* fixture.command(orphan, ["rev-parse", "--is-inside-work-tree"])).stdout.trim(),
          ).toBe("true");
        }),
      ),
  );

  it.live.each(["active", "outside-active-snapshot"] as const)(
    "does not report a folder referenced by a thread (%s)",
    (location) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* cleanupFixture();
          const worktreePath = `${fixture.config.worktreesDir}/repository/referenced`;
          yield* fixture.command(fixture.repo, [
            "worktree",
            "add",
            "-b",
            "referenced",
            worktreePath,
          ]);
          fixture.setThreads(
            location === "active"
              ? [shell({ branch: "referenced", worktreePath, status: "running" })]
              : [],
          );
          if (location !== "active")
            fixture.setStoredWorktreePaths([fixture.worktree, worktreePath]);
          yield* fixture.fs.utimes(worktreePath, 1, 1);
          const report = yield* fixture.service.runNow;
          expect(report.entries.filter((entry) => entry.threadId === null)).toEqual([]);
          expect(yield* fixture.fs.exists(worktreePath)).toBe(true);
        }),
      ),
  );

  it.live.each(["exact", "nested", "symlink"] as const)(
    "does not report a folder containing a project checkout (%s)",
    (location) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* cleanupFixture();
          fixture.setThreads([]);
          const worktreePath = `${fixture.config.worktreesDir}/repository/project-checkout`;
          yield* fixture.fs.makeDirectory(`${worktreePath}/nested`, { recursive: true });
          const alias = `${fixture.repo}/alias`;
          if (location === "symlink") yield* fixture.fs.symlink(`${worktreePath}/nested`, alias);
          fixture.setProjectRoots([
            fixture.repo,
            location === "exact"
              ? worktreePath
              : location === "nested"
                ? `${worktreePath}/nested`
                : alias,
          ]);
          yield* fixture.fs.utimes(worktreePath, 1, 1);
          expect((yield* fixture.service.runNow).entries).toEqual([]);
          expect(yield* fixture.fs.exists(worktreePath)).toBe(true);
        }),
      ),
  );

  it.live.each(["exact", "contains", "symlink"] as const)(
    "does not report project internals under a custom managed root (%s)",
    (location) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* cleanupFixture();
          fixture.setThreads([]);
          const source = `${fixture.repo}/src`;
          yield* fixture.fs.makeDirectory(`${source}/nested/deep`, { recursive: true });
          const alias = `${fixture.config.worktreesDir}/project-alias`;
          if (location === "symlink") {
            yield* fixture.fs.symlink(fixture.repo, alias);
            fixture.setProjectRoots([alias]);
          }
          if (location === "contains") fixture.setProjectRoots([fixture.repo, `${source}/nested`]);
          fixture.setSettings({
            worktreesDirectory: location === "contains" ? source : fixture.repo,
          });
          expect((yield* fixture.service.runNow).entries).toEqual([]);
          expect(yield* fixture.fs.exists(`${source}/nested/deep`)).toBe(true);
        }),
      ),
  );

  it.live.each(["direct", "symlink"] as const)(
    "reports an orphan under a managed root inside a project (%s)",
    (location) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const walked: string[] = [];
          const fixture = yield* cleanupFixture().pipe(
            Effect.provideService(FileSystem.FileSystem, {
              ...fs,
              readDirectory: (directory, options) => {
                walked.push(directory);
                return fs.readDirectory(directory, options);
              },
            }),
          );
          fixture.setThreads([]);
          const root = `${fixture.repo}/.worktrees`;
          const orphan = `${root}/repository/orphan`;
          const source = `${fixture.repo}/src`;
          yield* fs.makeDirectory(`${source}/nested/deep`, { recursive: true });
          yield* fixture.command(fixture.repo, ["worktree", "add", "-b", "orphan", orphan]);
          if (location === "symlink") {
            const alias = `${fixture.config.worktreesDir}/project-alias`;
            yield* fs.symlink(fixture.repo, alias);
            fixture.setProjectRoots([alias]);
          }
          fixture.setSettings({ worktreesDirectory: root });
          yield* fs.utimes(orphan, 1, 1);
          const report = yield* fixture.service.runNow;
          expect(report.entries).toEqual([
            expect.objectContaining({
              path: orphan,
              outcome: "kept",
              reason: "No chat uses this worktree",
            }),
          ]);
          expect(walked.some((directory) => directory.startsWith(source))).toBe(false);
          expect(yield* fs.readFileString(`${orphan}/tracked.txt`)).toBe("original\n");
        }),
      ),
  );

  it.live("reports an orphan containing a removed project checkout", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        fixture.setThreads([]);
        const orphan = `${fixture.config.worktreesDir}/repository/orphan`;
        const removed = `${orphan}/removed-checkout`;
        yield* fixture.command(fixture.repo, ["worktree", "add", "-b", "orphan", orphan]);
        yield* fixture.fs.makeDirectory(removed);
        yield* fixture.fs.remove(removed, { recursive: true });
        fixture.setProjectRoots([fixture.repo, removed]);
        yield* fixture.fs.utimes(orphan, 1, 1);
        const report = yield* fixture.service.runNow;
        expect(report.entries).toEqual([
          expect.objectContaining({
            path: orphan,
            outcome: "kept",
            reason: "No chat uses this worktree",
          }),
        ]);
        expect(yield* fixture.fs.readFileString(`${orphan}/tracked.txt`)).toBe("original\n");
      }),
    ),
  );

  it.live("skips project workspace internals while reporting a real orphan sibling", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        fixture.setThreads([]);
        const project = `${fixture.config.worktreesDir}/project-checkout`;
        const orphan = `${fixture.config.worktreesDir}/repository/orphan`;
        yield* fixture.fs.makeDirectory(`${project}/src/nested`, { recursive: true });
        yield* fixture.fs.makeDirectory(orphan, { recursive: true });
        yield* fixture.fs.writeFileString(`${orphan}/file`, "x");
        fixture.setProjectRoots([fixture.repo, project]);
        yield* fixture.fs.utimes(orphan, 1, 1);
        const report = yield* fixture.service.runNow;
        expect(report.entries).toEqual([
          expect.objectContaining({ path: orphan, outcome: "kept", bytes: 1 }),
        ]);
        expect(yield* fixture.fs.exists(`${project}/src/nested`)).toBe(true);
        expect(yield* fixture.fs.exists(orphan)).toBe(true);
      }),
    ),
  );

  it.live("skips symbolic links at both directory levels and disabled cleanup", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        fixture.setThreads([]);
        const outside = yield* fixture.fs.makeTempDirectoryScoped();
        yield* fixture.fs.makeDirectory(`${outside}/checkout`);
        const projectDirectory = `${fixture.config.worktreesDir}/repository`;
        yield* fixture.fs.makeDirectory(projectDirectory);
        yield* fixture.fs.symlink(outside, `${fixture.config.worktreesDir}/linked-project`);
        yield* fixture.fs.symlink(`${outside}/checkout`, `${projectDirectory}/linked-checkout`);
        yield* fixture.fs.symlink(`${outside}/missing`, `${projectDirectory}/dangling-link`);
        expect((yield* fixture.service.runNow).entries).toEqual([]);
        const orphan = `${projectDirectory}/orphan`;
        yield* fixture.fs.makeDirectory(orphan);
        fixture.disable();
        expect((yield* fixture.service.runNow).entries).toEqual([]);
        expect(yield* fixture.fs.exists(orphan)).toBe(true);
      }),
    ),
  );

  it.live("reports ordinary folders with an honest reason and keeps their files", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        fixture.setThreads([]);
        const folder = `${fixture.config.worktreesDir}/repository/leftover`;
        yield* fixture.fs.makeDirectory(folder, { recursive: true });
        yield* fixture.fs.writeFileString(`${folder}/payload`, "leftover data");
        yield* fixture.fs.utimes(folder, 1, 1);
        const report = yield* fixture.service.runNow;
        expect(report.entries).toEqual([
          expect.objectContaining({
            path: folder,
            outcome: "kept",
            bytes: 13,
            reason: "No chat uses this folder, and it is not a Git worktree",
          }),
        ]);
        expect(report.bytesFreed).toBe(0);
        expect(yield* fixture.fs.readFileString(`${folder}/payload`)).toBe("leftover data");
      }),
    ),
  );

  it.live("continues after an inaccessible directory's git probe", (context) =>
    runCleanupTest(
      Effect.gen(function* () {
        if ((yield* HostProcess.isWindows) || (yield* HostProcess.UserId) === 0)
          return context.skip();
        const fixture = yield* cleanupFixture();
        fixture.setThreads([]);
        const blocked = `${fixture.config.worktreesDir}/a-inaccessible`;
        const orphan = `${fixture.config.worktreesDir}/z-repository/orphan`;
        yield* fixture.fs.makeDirectory(blocked);
        yield* fixture.fs.makeDirectory(orphan, { recursive: true });
        yield* fixture.fs.writeFileString(`${orphan}/file`, "x");
        yield* fixture.fs.chmod(blocked, 0);
        yield* fixture.fs.utimes(orphan, 1, 1);
        const report = yield* fixture.service.runNow.pipe(
          Effect.ensuring(fixture.fs.chmod(blocked, 0o700).pipe(Effect.orDie)),
        );
        expect(report.entries).toEqual([
          expect.objectContaining({ path: orphan, outcome: "kept", bytes: 1 }),
        ]);
        expect(yield* fixture.fs.exists(orphan)).toBe(true);
      }),
    ),
  );

  it.live.each(["win32", "linux"] as const)(
    "compares thread paths with host casing rules and excludes existing projects (%s)",
    (platform) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* cleanupFixture().pipe(
            Effect.provideService(HostProcess.Platform, platform),
          );
          fixture.setThreads([]);
          const parent = `${fixture.config.worktreesDir}/repository`;
          const referenced = `${parent}/Referenced`;
          const project = `${parent}/Project`;
          const nested = `${parent}/Nested`;
          for (const folder of [referenced, project, nested]) {
            yield* fixture.fs.makeDirectory(`${folder}/child`, { recursive: true });
            yield* fixture.fs.utimes(folder, 1, 1);
          }
          fixture.setStoredWorktreePaths([fixture.worktree, referenced.toUpperCase()]);
          fixture.setProjectRoots([fixture.repo, project, `${nested}/child`]);
          const report = yield* fixture.service.runNow;
          expect(report.entries.map((entry) => entry.path).sort()).toEqual(
            platform === "win32" ? [] : [referenced],
          );
        }),
      ),
  );

  it.live("caps orphan entries while preserving kept totals", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        fixture.setThreads([]);
        for (let i = 0; i < 205; i++) {
          const orphan = `${fixture.config.worktreesDir}/repository/orphan-${i}`;
          yield* fixture.fs.makeDirectory(orphan, { recursive: true });
          yield* fixture.fs.writeFileString(`${orphan}/file`, "x");
          yield* fixture.fs.utimes(orphan, 1, 1);
        }
        const report = yield* fixture.service.runNow;
        expect(report.entries).toHaveLength(200);
        expect(report.entries.every((entry) => entry.bytes === 1)).toBe(true);
        expect(report.omittedCount).toBe(5);
        expect(report.counts).toEqual({ removed: 0, kept: 205, failed: 0 });
        expect(report.bytesFreed).toBe(0);
      }),
    ),
  );
});

describe("storage cleanup reports and local file policies", () => {
  it.live("rechecks monitor ownership immediately before cleaning untracked files", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        fixture.setPolicy("tracked-changes");
        yield* fixture.fs.writeFileString(`${fixture.worktree}/output.log`, "job result");
        fixture.startMonitorBeforeRemoval();
        expect((yield* fixture.service.runNow).entries[0]).toMatchObject({
          outcome: "kept",
          reason: "An agent or a command is still using it",
        });
        expect(yield* fixture.fs.readFileString(`${fixture.worktree}/output.log`)).toBe(
          "job result",
        );
      }),
    ),
  );

  it.live.each(["before-check", "while-measuring"] as const)(
    "keeps an idle checkout used by a monitor (%s)",
    (timing) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* pausedMeasurementFixture();
          // The projected provider session no longer owns a live runtime.
          fixture.setOpenSessionCwd(fixture.worktree);
          fixture.setSessionLive(false);
          if (timing === "before-check") fixture.setMonitorOwnsCwd(true);
          const cleanup = yield* fixture.service.runNow.pipe(Effect.forkChild);
          if (timing === "while-measuring") {
            yield* Deferred.await(fixture.measuring);
            fixture.setMonitorOwnsCwd(true);
          }
          yield* Deferred.succeed(fixture.resume, undefined);
          expect((yield* Fiber.join(cleanup)).entries[0]).toMatchObject({
            outcome: "kept",
            reason: "An agent or a command is still using it",
          });
          expect(yield* Deferred.isDone(fixture.measuring)).toBe(timing === "while-measuring");
          expect(yield* fixture.fs.readFileString(`${fixture.worktree}/tracked.txt`)).toBe(
            "original\n",
          );
        }),
      ),
  );

  it.live.each(["before-check", "while-measuring"] as const)(
    "keeps a worktree protected by a missing project root (%s)",
    (timing) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* pausedMeasurementFixture();
          if (timing === "before-check")
            fixture.setProjectRoots([fixture.repo, `${fixture.worktree}/removed-checkout`]);
          const cleanup = yield* fixture.service.runNow.pipe(Effect.forkChild);
          if (timing === "while-measuring") {
            yield* Deferred.await(fixture.measuring);
            fixture.setProjectRoots([fixture.repo, `${fixture.worktree}/removed-checkout`]);
          }
          yield* Deferred.succeed(fixture.resume, undefined);
          const report = yield* Fiber.join(cleanup);
          expect(report.entries[0]).toMatchObject({
            outcome: "kept",
            reason: "A project is inside it",
          });
          expect(yield* fixture.fs.readFileString(`${fixture.worktree}/tracked.txt`)).toBe(
            "original\n",
          );
        }),
      ),
  );

  it.live("measures nested regular files without following symlinks", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, worktree, setPolicy } = yield* cleanupFixture();
        setPolicy("tracked-changes");
        const sizes = yield* Effect.forEach(yield* fs.readDirectory(worktree), (name) =>
          fs.stat(`${worktree}/${name}`).pipe(Effect.map((stat) => Number(stat.size))),
        );
        const outside = yield* fs.makeTempDirectoryScoped();
        yield* fs.writeFileString(`${outside}/external`, "must not count");
        yield* fs.makeDirectory(`${worktree}/node_modules/nested`, { recursive: true });
        yield* fs.writeFileString(`${worktree}/node_modules/nested/file`, "count me");
        yield* fs.symlink(outside, `${worktree}/node_modules/directory-link`);
        yield* fs.symlink(`${outside}/external`, `${worktree}/node_modules/file-link`);
        yield* fs.symlink(`${outside}/missing`, `${worktree}/node_modules/dangling-link`);
        const report = yield* service.runNow;
        const bytes = sizes.reduce((sum, size) => sum + size, 8);
        expect(report.entries[0]).toMatchObject({ outcome: "removed", bytes, files: null });
        expect(report.bytesFreed).toBe(bytes);
        expect(yield* fs.readFileString(`${outside}/external`)).toBe("must not count");
      }),
    ),
  );
  it.live("counts space freed from a worktree containing an unfinished Electron archive", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, worktree, setPolicy } = yield* cleanupFixture();
        setPolicy("tracked-changes");
        let expected = 0;
        for (const name of yield* fs.readDirectory(worktree))
          expected += Number((yield* fs.stat(`${worktree}/${name}`)).size);
        yield* fs.makeDirectory(`${worktree}/node_modules`);
        yield* fs.writeFileString(`${worktree}/node_modules/part`, "partial");
        yield* fs.rename(`${worktree}/node_modules/part`, `${worktree}/node_modules/app.asar`);
        const report = yield* service.runNow;
        expect(report.entries[0]).toMatchObject({ outcome: "removed", bytes: expected + 7 });
        expect(report.bytesFreed).toBe(expected + 7);
      }).pipe(Effect.provide(QuickFiles.layerFileSystem)),
    ),
  );
  it.live("still removes a worktree when measuring its size fails", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { service, worktree } = yield* cleanupFixture().pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            readDirectory: (directory) => fs.readDirectory(`${directory}/missing-directory`),
          }),
        );
        const report = yield* service.runNow;
        expect(report.entries[0]).toMatchObject({ outcome: "removed", bytes: null, files: null });
        expect(report.bytesFreed).toBe(0);
        expect(yield* fs.exists(worktree)).toBe(false);
      }),
    ),
  );
  it.live.each([
    [
      "its owner's branch is cleared",
      (worktree: string) => [shell({ branch: null, worktreePath: worktree, updatedAt: at(0) })],
    ],
    [
      "its owner's branch changes",
      (worktree: string) => [shell({ branch: "other", worktreePath: worktree, updatedAt: at(0) })],
    ],
    [
      "its thread starts",
      (worktree: string) => [
        shell({ branch: "feature", worktreePath: worktree, status: "running" }),
      ],
    ],
    [
      "another thread starts using it",
      (worktree: string) => [
        shell({ branch: "feature", worktreePath: worktree }),
        shell({ id: ThreadId.make("thread-2"), branch: "feature", worktreePath: worktree }),
      ],
    ],
  ] as const)("keeps a worktree when %s during size measurement", ([, threadsWhileMeasuring]) =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* pausedMeasurementFixture();
        const { fs, worktree } = fixture;
        fixture.setPolicy("tracked-changes");
        yield* fs.writeFileString(`${worktree}/notes.txt`, "untracked\n");
        const cleanup = yield* fixture.service.runNow.pipe(Effect.forkChild);
        yield* Deferred.await(fixture.measuring);
        fixture.setThreads(threadsWhileMeasuring(worktree));
        yield* Deferred.succeed(fixture.resume, undefined);
        const report = yield* Fiber.join(cleanup);
        expect(report.entries[0]).toMatchObject({
          outcome: "kept",
          reason: "Its chat was just used or changed",
          bytes: null,
        });
        expect(report.bytesFreed).toBe(0);
        expect(yield* fs.exists(worktree)).toBe(true);
        expect(yield* fs.readFileString(`${worktree}/notes.txt`)).toBe("untracked\n");
      }),
    ),
  );
  it.live("keeps a thread's worktree folder that lost its .git link", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { fs, service, worktree } = yield* cleanupFixture();
        yield* fs.remove(`${worktree}/.git`);
        yield* fs.makeDirectory(`${worktree}/node_modules`);
        expect((yield* service.runNow).entries).toEqual([
          expect.objectContaining({ path: worktree, outcome: "kept" }),
        ]);
        expect(yield* fs.exists(`${worktree}/node_modules`)).toBe(true);
      }),
    ),
  );
  it.live("reads the thread snapshot once per sweep, not per worktree", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, snapshotReads } = yield* cleanupFixture();
        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "removed" });
        expect(snapshotReads()).toBe(1);
      }),
    ),
  );
  it.live.each([
    ["running", "ready", 1],
    ["stopped", "error", 2],
  ] as const)(
    "session updates to %s or %s during a sweep make %i sweep(s) in total",
    ([first, second, sweeps]) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* pausedMeasurementFixture();
          const handled = yield* Deferred.make<void>();
          // 20 updates arrive while the first automatic sweep measures the worktree.
          yield* fixture.activate(
            Stream.fromEffect(Deferred.await(fixture.measuring)).pipe(
              Stream.flatMap(() => Stream.range(0, 19)),
              Stream.map((index) => sessionUpdated(index, index % 2 === 0 ? first : second)),
              Stream.concat(
                Stream.fromEffect(Deferred.succeed(handled, undefined)).pipe(Stream.drain),
              ),
            ),
          );
          yield* Deferred.await(handled);
          yield* Deferred.succeed(fixture.resume, undefined);
          yield* fixture.service.drain;
          // One snapshot read per sweep.
          expect(fixture.snapshotReads()).toBe(sweeps);
        }),
      ),
  );
  it.live("does not measure a worktree kept for an open provider session", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const walked: Array<string> = [];
        const fixture = yield* cleanupFixture().pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            readDirectory: (directory, options) => {
              walked.push(directory);
              return fs.readDirectory(directory, options);
            },
          }),
        );
        const root = yield* fs.realPath(fixture.worktree);
        fixture.setOpenSessionCwd(fixture.worktree);
        const kept = yield* fixture.service.runNow;
        expect(kept.entries[0]).toMatchObject({
          outcome: "kept",
          reason: "An agent is still open in it",
          bytes: null,
        });
        expect(walked.filter((directory) => directory.startsWith(root))).toEqual([]);
        // The stored session stays ready after its runtime was released.
        fixture.setSessionLive(false);
        const removed = yield* fixture.service.runNow;
        expect(removed.entries[0]).toMatchObject({ outcome: "removed" });
        expect(removed.entries[0]?.bytes).toBeGreaterThan(0);
        expect(walked).toContain(root);
      }),
    ),
  );
  it.live("compares the checked-out branch without a full status", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, worktree, command, setThreads, fullStatusCalls } =
          yield* cleanupFixture();
        const changed = {
          outcome: "kept",
          reason: "Its branch changed, or a Git operation is paused in it",
        };
        yield* command(worktree, ["checkout", "--detach"]);
        expect((yield* service.runNow).entries[0]).toMatchObject(changed);
        // A branch that has no commit yet is still a different branch.
        yield* command(worktree, ["switch", "--orphan", "other"]);
        expect((yield* service.runNow).entries[0]).toMatchObject(changed);
        // Status output reserves a leading "(" for a detached HEAD.
        yield* command(worktree, ["switch", "-c", "(feature)", "feature"]);
        setThreads([shell({ branch: "(feature)", worktreePath: worktree })]);
        expect((yield* service.runNow).entries[0]).toMatchObject(changed);
        setThreads([shell({ branch: "feature", worktreePath: worktree })]);
        // Tags named after the branch or HEAD make Git's short names ambiguous.
        yield* command(worktree, ["tag", "feature", "feature"]);
        // Newer Git refuses to create a tag named HEAD, but still reads one.
        yield* command(worktree, ["update-ref", "refs/tags/HEAD", "refs/heads/feature"]);
        yield* command(worktree, ["switch", "feature"]);
        const index = (yield* command(worktree, ["rev-parse", "--git-path", "index"])).stdout;
        yield* fs.writeFileString(`${index.trim()}.lock`, "");
        const locked = (yield* service.runNow).entries[0];
        expect(locked).toMatchObject({ outcome: "failed" });
        expect(locked?.reason).toContain("Git index is locked");
        yield* fs.remove(`${index.trim()}.lock`);
        const gitFile = yield* fs.readFileString(`${worktree}/.git`);
        yield* fs.writeFileString(`${worktree}/.git`, "gitdir: /missing-git-directory\n");
        expect((yield* service.runNow).entries[0]).toMatchObject(changed);
        yield* fs.writeFileString(`${worktree}/.git`, gitFile);
        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "removed" });
        expect(fullStatusCalls()).toBe(0);
      }),
    ),
  );
  it("decodes reports from servers without size fields", () => {
    const report = decodeCleanupReport({
      trigger: "manual",
      startedAt: "2026-06-10T12:00:00.000Z",
      finishedAt: "2026-06-10T12:00:01.000Z",
      entries: [
        {
          kind: "worktree",
          outcome: "removed",
          reason: "Removed",
          path: null,
          threadId: null,
          threadTitle: null,
        },
      ],
      counts: { removed: 1, kept: 0, failed: 0 },
      omittedCount: 0,
    });
    expect(report.bytesFreed).toBe(0);
    expect(report.entries[0]).toMatchObject({ bytes: null, files: null });
  });
  it.live.each([
    ["any-local-files", ".env", "kept"],
    ["uncommitted-changes", ".env", "removed"],
    ["tracked-changes", ".env", "removed"],
    ["any-local-files", "notes.txt", "kept"],
    ["uncommitted-changes", "notes.txt", "kept"],
    ["tracked-changes", "notes.txt", "removed"],
    ["any-local-files", "tracked.txt", "kept"],
    ["uncommitted-changes", "tracked.txt", "kept"],
    ["tracked-changes", "tracked.txt", "kept"],
  ] as const)("applies %j", ([policy, file, outcome]) =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, worktree, setPolicy } = yield* cleanupFixture();
        setPolicy(policy);
        expect(yield* service.latestReport).toBeNull();
        yield* fs.writeFileString(`${worktree}/${file}`, "local data\n");
        const sizes = yield* Effect.forEach(yield* fs.readDirectory(worktree), (name) =>
          fs.stat(`${worktree}/${name}`).pipe(Effect.map((stat) => Number(stat.size))),
        );
        const bytes = sizes.reduce((sum, size) => sum + size, 0);
        const report = yield* service.runNow;
        yield* service.drain;
        expect(report.trigger).toBe("manual");
        expect(report.entries.filter((entry) => entry.kind === "worktree")).toMatchObject([
          {
            outcome,
            path: worktree,
            threadId: "thread-1",
            threadTitle: "Thread",
            bytes: outcome === "removed" ? bytes : null,
            files: null,
          },
        ]);
        expect(report.bytesFreed).toBe(outcome === "removed" ? bytes : 0);
        expect(yield* fs.exists(worktree)).toBe(outcome === "kept");
        expect(yield* service.latestReport).toEqual(report);
        if (outcome === "kept")
          expect(report.entries[0]?.reason).toContain(
            file === ".env" ? "ignored files (.env)" : "uncommitted changes (1 file)",
          );
      }),
    ),
  );
  // Claude gives a subagent a worktree in `.claude/worktrees`, which many repositories ignore.
  it.live.each(["locked", "paused", "using submodules"] as const)(
    "keeps an ignored nested checkout that is %s even with clean status",
    (state) =>
      runCleanupTest(
        Effect.gen(function* () {
          const { service, fs, worktree, command, setPolicy } = yield* cleanupFixture();
          setPolicy("uncommitted-changes");
          const inner = `${worktree}/dist/agent-1`;
          yield* command(worktree, ["worktree", "add", "-b", "agent-1", inner]);
          if (state === "locked") yield* command(worktree, ["worktree", "lock", inner]);
          else {
            const dir = yield* command(inner, [
              "rev-parse",
              "--git-path",
              state === "paused" ? "rebase-merge" : "modules",
            ]);
            yield* fs.makeDirectory(dir.stdout.trim());
          }
          yield* fs.writeFileString(`${inner}/.env`, "local data\n");
          const report = yield* service.runNow;
          expect(report.entries.find((entry) => entry.path === worktree)?.outcome).toBe("kept");
          expect(yield* fs.readFileString(`${inner}/.env`)).toBe("local data\n");
        }),
      ),
  );

  it.live.each([
    ["an unsaved file", "kept"],
    ["a commit on no branch", "kept"],
    ["everything on its branch", "removed"],
  ] as const)("with a worktree inside it that has %s, a checkout is %s", ([work, outcome]) =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, worktree, command, setPolicy } = yield* cleanupFixture();
        setPolicy("uncommitted-changes");
        const inner = `${worktree}/dist/agent-1`;
        yield* command(worktree, ["worktree", "add", "-b", "agent-1", inner]);
        yield* fs.writeFileString(`${inner}/result.txt`, "the subagent's work\n");
        if (work !== "an unsaved file") {
          if (work === "a commit on no branch") yield* command(inner, ["checkout", "--detach"]);
          yield* command(inner, ["add", "."]);
          yield* command(inner, ["commit", "-m", "result"]);
        }
        const report = yield* service.runNow;
        expect(report.entries.find((entry) => entry.path === worktree)?.outcome).toBe(outcome);
        expect(yield* fs.exists(`${inner}/result.txt`)).toBe(outcome === "kept");
        if (outcome === "kept")
          expect(report.entries[0]?.reason).toContain("orktree inside it (dist/agent-1)");
      }),
    ),
  );

  it.live.each(["ordinary", "bare", "untracked bare"] as const)(
    "keeps a separate %s repository inside build output",
    (kind) =>
      runCleanupTest(
        Effect.gen(function* () {
          const { service, worktree, fs, command, setPolicy } = yield* cleanupFixture();
          setPolicy("tracked-changes");
          const checkout = `${worktree}/${kind === "untracked bare" ? "build" : "dist"}/project`;
          yield* fs.makeDirectory(checkout, { recursive: true });
          if (kind !== "ordinary")
            yield* command(worktree, ["clone", "--bare", "--no-local", worktree, checkout]);
          else {
            yield* command(checkout, ["init", "-b", "mine"]);
            yield* command(checkout, [
              "-c",
              "user.name=Test",
              "-c",
              "user.email=test@example.test",
              "commit",
              "--allow-empty",
              "-m",
              "private",
            ]);
          }
          const before = (yield* command(checkout, ["rev-parse", "HEAD"])).stdout;
          const report = yield* service.runNow;
          expect(report.entries[0]?.outcome).toBe("kept");
          expect((yield* command(checkout, ["rev-parse", "HEAD"])).stdout).toBe(before);
        }),
      ),
  );

  it.live.each([
    "nothing of their own",
    "a local commit",
    "an edit",
    "a stash",
    "a lost source",
    "another worktree",
    "no ignored folder",
  ] as const)(
    "removes a worktree with packages Xcode fetched into it, unless they have %s",
    (own) =>
      runCleanupTest(
        Effect.gen(function* () {
          const { service, repo, worktree, fs, command, setPolicy } = yield* cleanupFixture();
          setPolicy("tracked-changes");
          const packages = `${worktree}/${own === "no ignored folder" ? "build" : "dist"}/SourcePackages`;
          const mirror = `${packages}/repositories/Package-1a2b`;
          const checkout = `${packages}/checkouts/Package`;
          const source = `${repo}-source`;
          yield* Effect.addFinalizer(() =>
            fs.remove(source, { recursive: true, force: true }).pipe(Effect.ignore),
          );
          yield* command(repo, ["clone", "--no-local", repo, source]);
          yield* command(repo, ["clone", "--mirror", "--no-local", source, mirror]);
          yield* command(repo, ["clone", "--shared", mirror, checkout]);
          yield* command(checkout, ["checkout", "--detach"]);
          const name = ["-c", "user.name=Test", "-c", "user.email=test@example.test"];
          if (own === "a local commit")
            yield* command(checkout, [...name, "commit", "--allow-empty", "-m", "private"]);
          if (own === "an edit" || own === "a stash")
            yield* fs.writeFileString(`${checkout}/tracked.txt`, "mine");
          if (own === "a stash") yield* command(checkout, [...name, "stash"]);
          if (own === "a lost source") yield* fs.remove(source, { recursive: true });
          if (own === "another worktree")
            yield* command(checkout, ["worktree", "add", "--detach", `${packages}/second`]);
          const report = yield* service.runNow;
          const removed = own === "nothing of their own";
          expect(report.entries[0]).toMatchObject({
            outcome: removed ? "removed" : "kept",
            ...(removed ? {} : { reason: "A separate Git repository is inside it" }),
          });
          expect(yield* fs.exists(checkout)).toBe(!removed);
        }),
      ),
  );

  it.live("cleans untracked files from a worktree whose folder is reached through a link", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, repo, worktree, fs, setPolicy, setThreads } = yield* cleanupFixture();
        setPolicy("tracked-changes");
        const path = yield* Path.Path;
        yield* fs.symlink(path.dirname(worktree), `${repo}/linked-root`);
        const stored = `${repo}/linked-root/${path.basename(worktree)}`;
        setThreads([shell({ branch: "feature", worktreePath: stored })]);
        yield* fs.writeFileString(`${worktree}/notes`, "output");
        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "removed" });
        expect(yield* fs.exists(worktree)).toBe(false);
      }),
    ),
  );

  it.live("keeps an ignored nested checkout that contains a kept file", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, worktree, command, setSettings } = yield* cleanupFixture();
        setSettings({
          storageCleanup: {
            ...DEFAULT_SERVER_SETTINGS.storageCleanup,
            worktreeAfterDays: 8,
            worktreeKeepWhen: "uncommitted-changes",
            keptPaths: ".env",
          },
        });
        const inner = `${worktree}/dist/agent-1`;
        yield* command(worktree, ["worktree", "add", "-b", "agent-1", inner]);
        yield* fs.writeFileString(`${inner}/.env`, "SECRET=1\n");
        const report = yield* service.runNow;
        expect(report.entries.find((entry) => entry.path === worktree)).toMatchObject({
          outcome: "kept",
        });
        expect(report.entries.find((entry) => entry.path === worktree)?.reason).toContain(
          "contains a kept file",
        );
        expect(yield* fs.readFileString(`${inner}/.env`)).toBe("SECRET=1\n");
      }),
    ),
  );

  it.live.each(["kept file", "nested lock", "nested rebase", "rebase"] as const)(
    "rechecks worktree protection after Review storage (%s)",
    (state) =>
      runCleanupTest(
        Effect.gen(function* () {
          const { service, fs, worktree, command, setSettings } = yield* cleanupFixture();
          yield* command(worktree, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
          const inner = `${worktree}/node_modules/audit`;
          yield* command(worktree, ["worktree", "add", "-b", "audit", inner]);
          const preview = yield* service.maintain({ action: "preview" });
          expect(preview.entries).toContainEqual(
            expect.objectContaining({ path: worktree, removable: true }),
          );
          if (state === "nested lock") yield* command(worktree, ["worktree", "lock", inner]);
          if (state === "nested rebase" || state === "rebase") {
            const dir = yield* command(state === "rebase" ? worktree : inner, [
              "rev-parse",
              "--git-path",
              "rebase-merge",
            ]);
            yield* fs.makeDirectory(dir.stdout.trim());
          }
          if (state === "kept file") {
            yield* fs.writeFileString(`${inner}/.env`, "keep this file");
            setSettings({
              storageCleanup: { ...DEFAULT_SERVER_SETTINGS.storageCleanup, keptPaths: ".env" },
            });
          }
          const result = yield* service
            .maintain({
              action: "remove-worktree",
              path: worktree,
              previewId: preview.maintenance!.previewId,
            })
            .pipe(Effect.result);
          expect(result._tag).toBe("Failure");
          expect(yield* fs.exists(`${inner}/tracked.txt`)).toBe(true);
        }),
      ),
  );

  it.live("applies kept paths from the root of each nested worktree", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const policy = {
          ...DEFAULT_SERVER_SETTINGS.storageCleanup,
          worktreeAfterDays: 8,
          worktreeKeepWhen: "tracked-changes" as const,
        };
        const { service, fs, worktree, command, setSettings } = yield* cleanupFixture({
          ...policy,
          keptPaths: ".env",
        });
        const inner = `${worktree}/dist/audit`;
        yield* command(worktree, ["worktree", "add", "-b", "audit", inner]);
        yield* fs.writeFileString(`${inner}/.env`, "keep this file");
        const entry = (yield* service.runNow).entries.find((item) => item.path === worktree);
        expect(entry?.outcome).toBe("kept");
        expect(yield* fs.readFileString(`${inner}/.env`)).toBe("keep this file");
        setSettings({ storageCleanup: policy });
        expect((yield* service.runNow).entries[0]?.outcome).toBe("removed");
      }),
    ),
  );

  it.live("keeps named files inside ignored folders even when deleting untracked files", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const policy = {
          ...DEFAULT_SERVER_SETTINGS.storageCleanup,
          worktreeAfterDays: 8,
          worktreeKeepWhen: "tracked-changes" as const,
        };
        const { service, fs, worktree, setSettings } = yield* cleanupFixture({
          ...policy,
          keptPaths: ".env, dist/local.db",
        });
        yield* fs.makeDirectory(`${worktree}/dist`);
        yield* fs.writeFileString(`${worktree}/dist/local.db`, "keep");
        yield* fs.writeFileString(`${worktree}/notes.txt`, "untracked");
        for (const _ of [1, 2]) {
          const report = yield* service.runNow;
          expect(report.entries[0]?.outcome).toBe("kept");
          expect(yield* fs.readFileString(`${worktree}/dist/local.db`)).toBe("keep");
          expect(yield* fs.readFileString(`${worktree}/notes.txt`)).toBe("untracked");
        }
        setSettings({ storageCleanup: { ...policy, keptPaths: ".env" } });
        expect((yield* service.runNow).entries[0]?.outcome).toBe("removed");
      }),
    ),
  );
  it.live.each(["lock reason", "inner repository", "new kept file", "tracked directory"] as const)(
    "respects worktree safeguards when cleaning untracked files (%s)",
    (why) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* cleanupFixture({
            ...DEFAULT_SERVER_SETTINGS.storageCleanup,
            worktreeAfterDays: 8,
            worktreeKeepWhen: "tracked-changes",
            keptPaths: "protected",
          });
          const { fs, worktree, command, service } = fixture;
          const cache = `${worktree}/cache`;
          yield* fs.makeDirectory(cache);
          yield* fs.writeFileString(`${cache}/file`, "mine");
          if (why === "lock reason")
            yield* command(worktree, [
              "worktree",
              "lock",
              "--reason",
              "contains modified or untracked files",
              worktree,
            ]);
          if (why === "inner repository") {
            yield* command(cache, ["init", "-b", "mine"]);
            yield* command(cache, ["add", "file"]);
            yield* command(cache, [
              "-c",
              "user.name=Test",
              "-c",
              "user.email=test@example.test",
              "commit",
              "-m",
              "only copy",
            ]);
          }
          if (why === "new kept file" || why === "tracked directory") {
            yield* fs.chmod(cache, 0o555);
            yield* Effect.addFinalizer(() => fs.chmod(cache, 0o755).pipe(Effect.ignore));
            if (why === "new kept file") fixture.writeAfterClean();
            else {
              yield* fs.makeDirectory(`${worktree}/tracked`);
              yield* fs.writeFileString(`${worktree}/tracked/file`, "source");
              yield* command(worktree, ["add", "tracked"]);
              yield* command(worktree, ["commit", "-m", "tracked"]);
              yield* fs.chmod(`${worktree}/tracked`, 0o555);
              yield* Effect.addFinalizer(() =>
                fs.chmod(`${worktree}/tracked`, 0o755).pipe(Effect.ignore),
              );
              fixture.editBeforeRemoval();
            }
          }
          const report = yield* service.runNow;
          if (why === "tracked directory")
            expect((yield* fs.stat(`${worktree}/tracked`)).mode & 0o777).toBe(0o555);
          else if (why === "new kept file")
            expect(yield* fs.readFileString(`${worktree}/protected`)).toBe("keep");
          else expect(yield* fs.readFileString(`${cache}/file`)).toBe("mine");
          expect(report.entries[0]?.outcome).not.toBe("removed");
        }),
      ),
  );

  it.live("never runs clean in a replacement repository after Git refuses removal", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        fixture.setPolicy("tracked-changes");
        fixture.replaceBeforeClean();
        yield* fixture.fs.writeFileString(`${fixture.worktree}/notes`, "notes");
        yield* fixture.service.runNow;
        expect(yield* fixture.fs.readFileString(`${fixture.worktree}/draft`)).toBe(
          "separate repository",
        );
      }),
    ),
  );

  it.live("removes a read-only untracked cache under the tracked-only policy", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, worktree, fs, setPolicy } = yield* cleanupFixture();
        setPolicy("tracked-changes");
        const cache = `${worktree}/cache`;
        yield* fs.makeDirectory(cache);
        yield* fs.writeFileString(`${cache}/file`, "output");
        yield* fs.chmod(cache, 0o555);
        yield* Effect.addFinalizer(() => fs.chmod(cache, 0o755).pipe(Effect.ignore));
        expect((yield* service.runNow).entries[0]?.outcome).toBe("removed");
        expect(yield* fs.exists(worktree)).toBe(false);
      }),
    ),
  );

  it.live("keeps files created after Git fails partway through deleting a worktree", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        const { fs, worktree } = fixture;
        const modules = `${worktree}/node_modules`;
        yield* fs.makeDirectory(modules);
        yield* fs.writeFileString(`${modules}/cache`, "cache");
        yield* fs.chmod(modules, 0o555);
        yield* Effect.addFinalizer(() => fs.chmod(modules, 0o755).pipe(Effect.ignore));
        fixture.writeAfterFailure();
        const report = yield* fixture.service.runNow;
        expect(yield* fs.readFileString(`${worktree}/draft`)).toBe("mine");
        expect(report.entries[0]?.outcome).toBe("failed");
      }),
    ),
  );

  it.live("preserves tracked edits written after the final status check", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        fixture.setPolicy("tracked-changes");
        fixture.editBeforeRemoval();
        yield* fixture.fs.writeFileString(`${fixture.worktree}/notes.txt`, "untracked\n");
        const report = yield* fixture.service.runNow;
        expect(report.entries[0]).toMatchObject({ outcome: "failed", bytes: null, files: null });
        expect(report.bytesFreed).toBe(0);
        expect(report.entries[0]?.reason).toContain("contains modified or untracked files");
        expect(yield* fixture.fs.readFileString(`${fixture.worktree}/tracked.txt`)).toBe(
          "late edit\n",
        );
        expect(yield* fixture.fs.exists(`${fixture.worktree}/notes.txt`)).toBe(false);
      }),
    ),
  );
  it.live("streams the current report and subsequent runs", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service } = yield* cleanupFixture();
        const reports = yield* service.reports.pipe(
          Stream.take(2),
          Stream.tap((report) => (report === null ? service.runNow : Effect.void)),
          Stream.runCollect,
        );
        expect(reports[0]).toBeNull();
        expect(reports[1]).toEqual(yield* service.latestReport);
        expect(reports[1]?.counts).toEqual({ removed: 1, kept: 0, failed: 0 });
      }),
    ),
  );
  it.live("caps entries while preserving totals and prioritizing removals", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, worktree, setThreads } = yield* cleanupFixture();
        const threads = [];
        for (let i = 0; i < 205; i++) {
          const worktreePath = `${worktree}-${i}`;
          yield* fs.makeDirectory(worktreePath);
          threads.push(
            shell({
              id: ThreadId.make(`thread-${i + 2}`),
              branch: "feature",
              worktreePath,
              status: "running",
            }),
          );
        }
        threads.push(shell({ branch: "feature", worktreePath: worktree }));
        setThreads(threads);
        const report = yield* service.runNow;
        expect(report.entries).toHaveLength(200);
        expect(report.omittedCount).toBe(6);
        expect(report.counts).toEqual({ removed: 1, kept: 205, failed: 0 });
        expect(report.entries[0]?.outcome).toBe("removed");
        expect(report.entries[0]?.bytes).toBeGreaterThan(0);
        expect(report.bytesFreed).toBe(report.entries[0]?.bytes);
      }),
    ),
  );
  it.live("keeps staged edits in tracked-only mode", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, worktree, setPolicy, command } = yield* cleanupFixture();
        setPolicy("tracked-changes");
        yield* fs.writeFileString(`${worktree}/tracked.txt`, "staged\n");
        yield* command(worktree, ["add", "tracked.txt"]);
        expect((yield* service.runNow).entries[0]).toMatchObject({
          outcome: "kept",
          reason: "Has uncommitted changes (1 file)",
        });
        expect(yield* fs.exists(worktree)).toBe(true);
      }),
    ),
  );
  it.live(
    "reports shared and running worktrees but omits disabled rules and missing directories",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* cleanupFixture();
          const { service, fs, worktree, setThreads } = fixture;
          setThreads([shell({ branch: "feature", worktreePath: worktree, status: "running" })]);
          expect((yield* service.runNow).entries[0]?.reason).toContain("Its chat is still working");
          setThreads([
            shell({ branch: "feature", worktreePath: worktree }),
            shell({ id: ThreadId.make("thread-2"), branch: "feature", worktreePath: worktree }),
          ]);
          expect((yield* service.runNow).entries[0]?.reason).toBe("Shared by 2 chats");
          fixture.disable();
          expect((yield* service.runNow).entries).toEqual([]);
          yield* fs.remove(worktree, { recursive: true });
          expect(
            (yield* service.runNow).entries.filter((entry) => entry.kind === "worktree"),
          ).toEqual([]);
        }),
      ),
  );
  it.live("serializes concurrent requests and returns each run's report", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service } = yield* cleanupFixture();
        const reports = yield* Effect.all([service.runNow, service.runNow], {
          concurrency: "unbounded",
        });
        yield* service.drain;
        expect(
          reports.flatMap((report) => report.entries).filter((entry) => entry.kind === "worktree"),
        ).toMatchObject([{ outcome: "removed" }]);
        expect(yield* service.latestReport).toEqual(reports[1]);
      }),
    ),
  );
  it.live("aggregates expired artifacts and rotated logs through an aliased server base", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const base = yield* fs.makeTempDirectoryScoped();
        const aliasParent = yield* fs.makeTempDirectoryScoped();
        const alias = `${aliasParent}/storage`;
        yield* fs.symlink(base, alias);
        const { service, config, enableFiles, disable } = yield* cleanupFixture().pipe(
          Effect.provide(ServerConfig.layerTest(process.cwd(), alias)),
        );
        disable();
        enableFiles();
        yield* fs.makeDirectory(config.browserArtifactsDir, { recursive: true });
        yield* fs.makeDirectory(config.logsDir, { recursive: true });
        for (const name of ["one.png", "two.webm"]) {
          const file = config.browserArtifactsDir + "/" + name;
          yield* fs.writeFileString(file, "capture");
          yield* fs.utimes(file, 1, 1);
        }
        for (const name of ["server.log.1", "server.log.2", "server.log"]) {
          const file = config.logsDir + "/" + name;
          yield* fs.writeFileString(file, "log");
          yield* fs.utimes(file, 1, 1);
        }
        const report = yield* service.runNow;
        expect(report.entries.filter((entry) => entry.kind !== "worktree")).toMatchObject([
          {
            kind: "browser-artifacts",
            outcome: "removed",
            reason: "Removed 2 browser artifacts",
            bytes: 14,
            files: 2,
          },
          {
            kind: "logs",
            outcome: "removed",
            reason: "Removed 2 rotated logs",
            bytes: 6,
            files: 2,
          },
        ]);
        expect(report.bytesFreed).toBe(20);
        expect(yield* fs.readDirectory(config.browserArtifactsDir)).toEqual([]);
        expect(yield* fs.exists(config.logsDir + "/server.log")).toBe(true);
        expect(yield* fs.exists(config.logsDir + "/server.log.1")).toBe(false);
        expect(yield* fs.exists(config.logsDir + "/server.log.2")).toBe(false);

        const outside = yield* fs.makeTempDirectoryScoped();
        const outsideFile = `${outside}/outside.png`;
        yield* fs.writeFileString(outsideFile, "capture");
        yield* fs.utimes(outsideFile, 1, 1);
        yield* fs.remove(config.browserArtifactsDir, { recursive: true });
        yield* fs.symlink(outside, config.browserArtifactsDir);
        expect((yield* service.runNow).bytesFreed).toBe(0);
        expect(yield* fs.exists(outsideFile)).toBe(true);
      }),
    ),
  );
  it.live.each(["locked", "with a submodule"] as const)(
    "keeps the files of a worktree that Git will not remove (%s)",
    (why) =>
      runCleanupTest(
        Effect.gen(function* () {
          const { service, fs, worktree, command, setPolicy } = yield* cleanupFixture();
          setPolicy("tracked-changes");
          if (why === "locked") yield* command(worktree, ["worktree", "lock", worktree]);
          else {
            // Where Git keeps the submodules a worktree has checked out.
            const modules = yield* command(worktree, ["rev-parse", "--git-path", "modules"]);
            yield* fs.makeDirectory(modules.stdout.trim());
          }
          yield* fs.writeFileString(`${worktree}/.env`, "KEY=1\n");
          yield* fs.writeFileString(`${worktree}/notes.md`, "mine\n");
          const report = yield* service.runNow;
          expect(report.entries[0]).toMatchObject({ outcome: "failed" });
          expect(yield* fs.readFileString(`${worktree}/.env`)).toBe("KEY=1\n");
          expect(yield* fs.readFileString(`${worktree}/notes.md`)).toBe("mine\n");
        }),
      ),
  );
  it.live("one file that cannot be read or removed does not keep the others", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { service, config, enableFiles, disable } = yield* cleanupFixture().pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            remove: (target, options) =>
              target.endsWith("held.png")
                ? // As for a file another program holds open.
                  fs.remove(`${target}/not-a-folder`)
                : fs.remove(target, options),
          }),
        );
        disable();
        enableFiles();
        yield* fs.makeDirectory(config.browserArtifactsDir, { recursive: true });
        yield* fs.makeDirectory(config.logsDir, { recursive: true });
        // A link to nothing, as a browser that was killed leaves behind.
        yield* fs.symlink("/nowhere/at-all", `${config.logsDir}/a-link`);
        for (const file of [
          `${config.browserArtifactsDir}/held.png`,
          `${config.browserArtifactsDir}/old.png`,
          `${config.browserArtifactsDir}/zebra.png`,
          `${config.logsDir}/server.log.1`,
        ]) {
          yield* fs.writeFileString(file, "capture");
          yield* fs.utimes(file, 1, 1);
        }
        const report = yield* service.runNow;
        expect(yield* fs.readDirectory(config.browserArtifactsDir)).toEqual(["held.png"]);
        expect(yield* fs.exists(`${config.logsDir}/server.log.1`)).toBe(false);
        expect(report.entries.filter((entry) => entry.kind !== "worktree")).toMatchObject([
          { kind: "browser-artifacts", outcome: "failed", files: 2 },
          { kind: "logs", outcome: "removed", files: 1 },
        ]);
      }),
    ),
  );
  it.live("a deleted chat whose record is damaged does not end the clean-up of the others", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, worktree, repo, setDeletedThreads } = yield* cleanupFixture();
        setDeletedThreads([
          shell({
            id: ThreadId.make("damaged"),
            branch: "gone",
            worktreePath: `${repo}/gone`,
            createdAt: "no date" as never,
            deletedAt: at(0),
          }),
        ]);
        const report = yield* service.runNow;
        expect(report.counts.failed).toBe(0);
        expect(yield* fs.exists(worktree)).toBe(false);
      }),
    ),
  );
  it.live.each(["invalid", "missing id", "linked cwd"] as const)(
    "protects an open session with a damaged or aliased record (%s)",
    (problem) =>
      runCleanupTest(
        Effect.gen(function* () {
          const { service, fs, worktree, repo, setDamagedSessions, setSessionLive } =
            yield* cleanupFixture();
          const alias = `${repo}/alias`;
          yield* fs.symlink(worktree, alias);
          setDamagedSessions([
            problem === "invalid"
              ? '{"id":'
              : JSON.stringify(
                  problem === "missing id" ? { cwd: worktree } : { id: "session-2", cwd: alias },
                ),
          ]);
          const preview = yield* service.maintain({ action: "preview" });
          expect(preview.entries[0]?.reason).toContain("agent");
          expect((yield* service.runNow).entries[0]?.outcome).toBe("kept");
          expect(yield* fs.exists(worktree)).toBe(true);
          setSessionLive(false);
          expect((yield* service.runNow).entries[0]?.outcome).toBe("removed");
        }),
      ),
  );

  it.live("one agent session that this build cannot read does not keep every worktree", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, worktree, setDamagedSessions, setOpenSessionCwd } =
          yield* cleanupFixture();
        // Left by another build of the app, or cut off.
        const damaged = ['{"id":"session-0","cwd":"/gone","status":"new"}', '{"id":"sess'];
        setDamagedSessions(damaged, "released");
        setOpenSessionCwd(worktree);
        expect((yield* service.runNow).entries[0]).toMatchObject({
          outcome: "kept",
          reason: "An agent is still open in it",
        });
        // The folder is all that counts, so one written by a newer build still protects it.
        setOpenSessionCwd(null);
        setDamagedSessions([JSON.stringify({ id: "session-2", cwd: worktree, status: "new" })]);
        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "kept" });
        setDamagedSessions(damaged, "released");
        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "removed" });
        expect(yield* fs.exists(worktree)).toBe(false);
      }),
    ),
  );
  // Go's downloaded modules and Bazel's outputs are folders nobody may write in. Git gives such a
  // worktree up half-way: its files and its record are gone, the folder stays.
  it.live.each(["uncommitted-changes", "tracked-changes"] as const)(
    "removes a worktree with a read-only folder in it whole: %s",
    (policy) =>
      runCleanupTest(
        Effect.gen(function* () {
          const { service, fs, repo, worktree, command, setPolicy } = yield* cleanupFixture();
          setPolicy(policy);
          const modules = `${worktree}/node_modules/pkg/mod`;
          yield* fs.makeDirectory(modules, { recursive: true });
          yield* fs.writeFileString(`${modules}/go.mod`, "module\n");
          // Only Git asks about this one, so the folder is cleaned first.
          if (policy === "tracked-changes")
            yield* fs.writeFileString(`${worktree}/notes.txt`, "notes\n");
          yield* fs.chmod(modules, 0o555);
          yield* Effect.addFinalizer(() => fs.chmod(modules, 0o755).pipe(Effect.ignore));
          const report = yield* service.runNow;
          expect(report.entries[0]).toMatchObject({ outcome: "removed", path: worktree });
          expect(yield* fs.exists(worktree)).toBe(false);
          expect((yield* command(repo, ["worktree", "list"])).stdout).not.toContain(worktree);
        }),
      ),
  );
  it.live("says in one line what was removed and why the rest stays, not every hour again", () => {
    const lines: unknown[] = [];
    const logger = Logger.make(({ message }) => {
      if (Array.isArray(message) && message[0] === "storage cleanup finished")
        lines.push(message[1]);
    });
    return runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, worktree } = yield* cleanupFixture();
        const edited = `${worktree}/notes.txt`;
        yield* fs.writeFileString(edited, "notes\n");
        yield* service.runNow;
        yield* service.runNow;
        expect(lines).toMatchObject([
          { removed: 0, failed: 0, keptBecause: { "Has uncommitted changes": 1 } },
        ]);
        yield* fs.remove(edited);
        yield* service.runNow;
        expect(lines.slice(1)).toMatchObject([{ removed: 1, keptBecause: {} }]);
      }).pipe(Effect.provide(Logger.layer([logger]))),
    );
  });
  it.live.each(["pending cleanup", "a program left running"] as const)(
    "keeps a deleted chat's worktree while its deleted child has %s",
    (why) =>
      runCleanupTest(
        Effect.gen(function* () {
          let running = why === "a program left running";
          const fixture = yield* cleanupFixture().pipe(
            Effect.provideService(AgentScope, {
              ...AgentScope.defaultValue(),
              left: Effect.sync(() => (running ? [{ threadId: "child" }] : [])),
            }),
          );
          const { worktree, setThreads, setDeletedThreads, service, command, repo } = fixture;
          setThreads([]);
          setDeletedThreads(
            ["lead", "child"].map((id) =>
              shell({
                id: ThreadId.make(id),
                worktreePath: worktree,
                branch: id === "child" && running ? null : "feature",
                deletedAt: at(0),
              }),
            ),
          );
          yield* command(worktree, ["commit", "--allow-empty", "-m", "branch only"]);
          const head = (yield* command(worktree, ["rev-parse", "HEAD"])).stdout;
          if (why === "pending cleanup") fixture.pendingCleanup.add("child");
          expect((yield* service.runNow).entries[0]?.outcome).toBe("kept");
          expect(yield* fixture.fs.exists(worktree)).toBe(true);
          fixture.pendingCleanup.clear();
          running = false;
          expect((yield* service.runNow).entries[0]?.outcome).toBe("removed");
          expect((yield* command(repo, ["rev-parse", "refs/heads/feature"])).stdout).toBe(head);
        }),
      ),
  );

  it.live("lists the folder of a deleted chat and its deleted subagents once", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, worktree, setThreads, setDeletedThreads } = yield* cleanupFixture();
        setThreads([]);
        setDeletedThreads(
          ["lead", "child-1", "child-2"].map((id) =>
            shell({
              id: ThreadId.make(id),
              branch: "feature",
              worktreePath: worktree,
              deletedAt: at(0),
            }),
          ),
        );
        yield* fs.writeFileString(`${worktree}/tracked.txt`, "unsaved\n");
        const report = yield* service.runNow;
        expect(report.entries.filter((entry) => entry.kind === "worktree")).toMatchObject([
          { outcome: "kept", threadId: "lead", reason: "Has uncommitted changes (1 file)" },
        ]);
      }),
    ),
  );
  it.live("reports git failures without aborting the remaining categories", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, worktree, command, enableFiles } = yield* cleanupFixture();
        enableFiles();
        yield* command(worktree, ["worktree", "lock", worktree]);
        const report = yield* service.runNow;
        expect(report.entries[0]).toMatchObject({ outcome: "failed" });
        expect(report.entries[0]?.reason).toContain("git worktree remove: fatal:");
        expect(report.entries.map((entry) => entry.kind)).toEqual([
          "worktree",
          "browser-artifacts",
          "logs",
        ]);
      }),
    ),
  );
  it.live("keeps a worktree with a paused bisect or cherry-pick", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, worktree, command } = yield* cleanupFixture();
        yield* command(worktree, ["bisect", "start"]);
        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "kept" });
        expect(yield* fs.exists(worktree)).toBe(true);
        yield* command(worktree, ["bisect", "reset"]);
        // Picking a commit the branch already has stops with nothing to commit.
        yield* Effect.flip(command(worktree, ["cherry-pick", "main"]));
        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "kept" });
        expect(yield* fs.exists(worktree)).toBe(true);
        yield* command(worktree, ["cherry-pick", "--abort"]);
        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "removed" });
      }),
    ),
  );
  it.live.each([["with its Git link broken"], ["with its Git link repaired"]] as const)(
    "keeps a worktree %s when its project folder was moved",
    ([state]) =>
      runCleanupTest(
        Effect.gen(function* () {
          const { service, fs, repo, worktree, command } = yield* cleanupFixture({
            ...DEFAULT_SERVER_SETTINGS.storageCleanup,
            worktreeOnMerge: true,
            worktreeAfterDays: null,
          });
          const moved = `${yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-moved-" })}/repo`;
          yield* fs.rename(repo, moved);
          yield* Effect.addFinalizer(() => fs.rename(moved, repo).pipe(Effect.ignore));
          if (state === "with its Git link repaired")
            yield* command(moved, ["worktree", "repair", worktree]);
          expect((yield* service.runNow).entries[0]).toMatchObject({
            kind: "worktree",
            outcome: "kept",
            reason: "Project folder is missing",
          });
          expect(yield* fs.exists(worktree)).toBe(true);
        }),
      ),
  );
});

describe("settled worktree retention", () => {
  it.effect.each([
    "immediate",
    "settle-script",
    "expired",
    "boundary",
    "wait",
    "recent-update",
    "active",
    "dirty",
    "project-off",
    "project-custom",
    "inactive-settling",
  ] as const)("applies retention and safety checks (%s)", (scenario) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture();
      const days = ["wait", "boundary", "expired", "recent-update"].includes(scenario) ? 8 : 0;
      const rules = {
        ...DEFAULT_SERVER_SETTINGS.storageCleanup,
        worktreeSettledAfterDays:
          scenario === "project-custom" || scenario === "inactive-settling" ? null : days,
        // Another rule must not bypass the settle-script grace either.
        worktreeAfterDays: scenario === "inactive-settling" ? 1 : null,
      };
      fixture.setSettings({
        storageCleanup: rules,
        projectSettingsOverrides: {
          [ProjectId.make("project-1")]:
            scenario === "project-off"
              ? { worktreeCleanup: { mode: "off" } }
              : scenario === "project-custom"
                ? {
                    worktreeCleanup: {
                      mode: "custom",
                      rules: { ...rules, worktreeSettledAfterDays: 0 },
                    },
                  }
                : {},
        },
      });
      const thread = shell({
        branch: "feature",
        worktreePath: fixture.worktree,
        settledAt:
          scenario === "active"
            ? null
            : at(
                scenario === "expired" ||
                  scenario === "recent-update" ||
                  scenario === "inactive-settling"
                  ? -20 * DAY_MS
                  : scenario === "boundary"
                    ? -8 * DAY_MS
                    : scenario === "wait"
                      ? -8 * DAY_MS + 1
                      : scenario === "settle-script"
                        ? 0
                        : -60_000,
              ),
        updatedAt: at(
          scenario === "recent-update" ||
            scenario === "settle-script" ||
            scenario === "inactive-settling"
            ? 0
            : -10 * DAY_MS,
        ),
      });
      fixture.setThreads([thread]);
      if (scenario === "dirty")
        yield* fixture.fs.writeFileString(`${fixture.worktree}/tracked.txt`, "edit\n");
      const report = yield* fixture.service.runNow;
      const removed = ["immediate", "expired", "boundary", "project-custom"].includes(scenario);
      expect(yield* fixture.fs.exists(fixture.worktree)).toBe(!removed);
      expect(report.counts.removed).toBe(removed ? 1 : 0);
      if (scenario !== "project-off") {
        const reason =
          scenario === "active"
            ? "Not settled"
            : scenario === "wait"
              ? "Settled for 7 of 8 days"
              : ["settle-script", "recent-update", "inactive-settling"].includes(scenario)
                ? "Settled moments ago"
                : scenario === "dirty"
                  ? "Has uncommitted changes (1 file)"
                  : `Settled for ${scenario === "expired" ? 20 : scenario === "boundary" ? 8 : 0} days`;
        expect(report.entries[0]).toMatchObject({ outcome: removed ? "removed" : "kept", reason });
      }
      expect(thread.branch).toBe("feature");
      expect(
        (yield* fixture.command(fixture.repo, ["rev-parse", "--verify", "refs/heads/feature"]))
          .exitCode,
      ).toBe(0);
    }).pipe(Effect.provide(cleanupTestLayer), Effect.scoped),
  );
});

describe("settled worktree rechecks", () => {
  it.live.each([{ settledAt: null }, { settledAt: at(DAY_MS) }])(
    "keeps a checkout changed during measurement (%j)",
    (change) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* pausedMeasurementFixture();
          const thread = shell({
            branch: "feature",
            worktreePath: fixture.worktree,
            settledAt: at(0),
          });
          fixture.setSettings({
            storageCleanup: {
              ...DEFAULT_SERVER_SETTINGS.storageCleanup,
              worktreeSettledAfterDays: 0,
            },
          });
          fixture.setThreads([thread]);
          const run = yield* fixture.service.runNow.pipe(Effect.forkChild);
          yield* Deferred.await(fixture.measuring);
          fixture.setThreads([{ ...thread, ...change }]);
          yield* Deferred.succeed(fixture.resume, undefined);
          const report = yield* Fiber.join(run);
          expect(report.entries[0]?.reason).toBe("Its chat was just used or changed");
          expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
        }),
      ),
  );
});

it.live("keeps saved usage data when removing a settled checkout", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const fixture = yield* cleanupFixture();
      fixture.setSettings({
        storageCleanup: { ...DEFAULT_SERVER_SETTINGS.storageCleanup, worktreeSettledAfterDays: 0 },
      });
      fixture.setThreads([
        shell({ branch: "feature", worktreePath: fixture.worktree, settledAt: at(0) }),
      ]);
      yield* fixture.fs.makeDirectory(fixture.config.stateDir, { recursive: true });
      const cachePath = `${fixture.config.stateDir}/${SCAN_CACHE_FILE_NAME}`;
      const savedUsage = JSON.stringify({ tokens: 12345, cost: 1.25 });
      yield* fixture.fs.writeFileString(cachePath, savedUsage);
      expect((yield* fixture.service.runNow).counts.removed).toBe(1);
      expect(yield* fixture.fs.readFileString(cachePath)).toBe(savedUsage);
    }),
  ),
);

it.live.each(["thread.settled", "stopped", "ready"] as const)(
  "leaves settled cleanup to the regular sweeps after %s",
  (trigger) =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* pausedMeasurementFixture({
          ...DEFAULT_SERVER_SETTINGS.storageCleanup,
          worktreeSettledAfterDays: 0,
        });
        fixture.setSettings({
          storageCleanup: {
            ...DEFAULT_SERVER_SETTINGS.storageCleanup,
            worktreeSettledAfterDays: 0,
          },
        });
        const thread = shell({
          branch: "feature",
          worktreePath: fixture.worktree,
          settledAt: at(0),
        });
        fixture.setThreads([thread]);
        const { threadLink: _linkSummary, threadLinks: _linkSummaries, ...appThread } = thread;
        const handled = yield* Deferred.make<void>();
        yield* fixture.activate(
          Stream.fromEffect(Deferred.await(fixture.measuring)).pipe(
            Stream.flatMap(() => Stream.range(0, 19)),
            Stream.map((index): OrchestrationV2DomainEvent =>
              trigger === "thread.settled"
                ? {
                    id: EventId.make(`settled-${index}`),
                    type: "thread.settled",
                    threadId: thread.id,
                    occurredAt: at(0),
                    payload: { ...appThread, lastVisitedAt: null },
                  }
                : sessionUpdated(index, trigger),
            ),
            Stream.concat(
              Stream.fromEffect(Deferred.succeed(handled, undefined)).pipe(Stream.drain),
            ),
          ),
        );
        yield* Deferred.await(handled);
        yield* Deferred.succeed(fixture.resume, undefined);
        yield* fixture.service.drain;
        expect(fixture.snapshotReads()).toBe(1);
      }),
    ),
);

it.live.each(["monitor", "subagent"] as const)(
  "frees a checkout only after its %s pin is released",
  (kind) =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        fixture.setMonitorOwnsCwd(true, kind);
        expect((yield* fixture.service.runNow).entries[0]).toMatchObject({
          outcome: "kept",
          reason: "An agent or a command is still using it",
        });
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
        fixture.setMonitorOwnsCwd(false);
        expect((yield* fixture.service.runNow).entries[0]).toMatchObject({ outcome: "removed" });
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(false);
      }),
    ),
);
