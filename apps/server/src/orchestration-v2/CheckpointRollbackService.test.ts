import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it, vi } from "@effect/vitest";
import {
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  NodeId,
  type OrchestrationV2ThreadProjection,
  PlanId,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Option from "effect/Option";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import * as Layer from "effect/Layer";

import * as GitWorkflow from "../git/GitWorkflowService.ts";
import { withWorkspaceLease } from "../workspace/workspaceLease.ts";
import { ProviderWorkspaceMissingError } from "../provider/Errors.ts";
import { resolveCodexRollbackTurns } from "./Adapters/CodexAdapterV2.ts";
import { isCheckpointRestoreIsolated } from "./CheckpointRestoreSafety.ts";
import * as CheckpointService from "./CheckpointService.ts";
import * as CheckpointRollbackService from "./CheckpointRollbackService.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as EventSink from "./EventSink.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as RunFinalization from "./RunFinalizationService.ts";
import * as RuntimePolicy from "./RuntimePolicy.ts";

// A root that does not exist never overlaps, so other owners decide isolation.
const unrelatedProject = Option.some({
  workspaceRoot: "/nonexistent/t3-rollback-project",
} as never);
const layerCheckpointRollbackService = CheckpointRollbackService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      NodeServices.layer,
      Layer.mock(GitWorkflow.GitWorkflowService)({}),
      Layer.mock(ProjectStore.ProjectStoreV2)({ get: () => Effect.succeed(unrelatedProject) }),
    ),
  ),
);

it.effect.each(["initial", "waiting"])(
  "rejects a non-ready checkpoint from %s before opening a session or restoring files",
  (state) => {
    const threadId = ThreadId.make("thread:rollback-non-ready");
    const providerThreadId = ProviderThreadId.make("provider-thread:rollback-non-ready");
    const providerSessionId = ProviderSessionId.make("provider-session:rollback-non-ready");
    const checkpointId = CheckpointId.make("checkpoint:rollback-non-ready");
    const scopeId = CheckpointScopeId.make("checkpoint-scope:rollback-non-ready");
    const providerInstanceId = ProviderInstanceId.make("provider_rollback_non_ready");
    const restore = vi.fn(() => Effect.die("checkpoint restore must not run"));
    const open = vi.fn(() => Effect.die("provider session open must not run"));
    const resolveRuntimePolicy = vi.fn(() => Effect.die("runtime policy resolution must not run"));
    const readEntered = Deferred.makeUnsafe<void>();
    const release = Deferred.makeUnsafe<void>();
    let readCount = 0;
    let projection = {
      thread: {
        worktreePath: process.cwd(),
        activeProviderThreadId: providerThreadId,
        modelSelection: { instanceId: providerInstanceId, model: "test-model" },
      },
      providerThreads: [{ id: providerThreadId, providerSessionId, providerInstanceId }],
      checkpoints: [
        {
          id: checkpointId,
          scopeId,
          status: state === "waiting" ? "ready" : "stale",
          appRunOrdinal: 0,
        },
      ],
      checkpointScopes: [{ id: scopeId, cwd: process.cwd() }],
    } as unknown as OrchestrationV2ThreadProjection;
    const getThreadRecords = vi.fn<ProjectionStore.ProjectionStoreV2Shape["getThreadRecords"]>(
      () => {
        const current = projection;
        readCount++;
        return readCount === 1
          ? Deferred.succeed(readEntered, undefined).pipe(Effect.as(current))
          : Effect.succeed(current);
      },
    );
    const testLayer = layerCheckpointRollbackService.pipe(
      Layer.provide(
        Layer.mergeAll(
          ThreadCommandExecutor.layer,
          Layer.mock(CheckpointService.CheckpointServiceV2)({ restore }),
          Layer.mock(EventSink.EventSinkV2)({}),
          IdAllocator.layer,
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getOpenProposedPlans: () => Effect.succeed([]),
            getThreadRecords,
            getChatFolders: () => Effect.succeed([]),
          }),
          Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({ open }),
          Layer.mock(RuntimePolicy.RuntimePolicyV2)({ resolve: resolveRuntimePolicy }),
        ),
      ),
    );

    return Effect.gen(function* () {
      const service = yield* CheckpointRollbackService.CheckpointRollbackServiceV2;
      const holder =
        state === "waiting"
          ? yield* withWorkspaceLease(process.cwd(), Deferred.await(release)).pipe(
              Effect.forkChild({ startImmediately: true }),
            )
          : undefined;
      const rollback = yield* service
        .execute({
          requestId: "rewind",
          threadId,
          providerThreadId,
          checkpointId,
          scopeId,
        })
        .pipe(Effect.flip, Effect.forkChild({ startImmediately: true }));
      if (state === "waiting") {
        yield* Deferred.await(readEntered);
        projection = {
          ...projection,
          checkpoints: projection.checkpoints.map((checkpoint) => ({
            ...checkpoint,
            status: "stale",
          })),
        };
        yield* Deferred.succeed(release, undefined);
        if (holder !== undefined) yield* Fiber.join(holder);
      }
      const error = yield* Fiber.join(rollback);

      assert.equal(getThreadRecords.mock.calls.length, 2);
      assert.deepEqual(getThreadRecords.mock.calls[0]?.[1], []);
      assert.equal(getThreadRecords.mock.calls[1]?.[1].includes("checkpoints"), true);
      assert.equal(error.reason, "rollback-target-invalid");
      assert.equal(
        error.message,
        `Rollback target ${checkpointId} for provider thread ${providerThreadId} on thread ${threadId} is incomplete or invalid.`,
      );
      assert.equal(error.cause, undefined);
      assert.equal(resolveRuntimePolicy.mock.calls.length, 0);
      assert.equal(open.mock.calls.length, 0);
      assert.equal(restore.mock.calls.length, 0);
    }).pipe(Effect.provide(testLayer));
  },
);

it.effect("rejects a rollback when another provider thread became active", () => {
  const threadId = ThreadId.make("thread:rollback-inactive-provider-thread");
  const requestedProviderThreadId = ProviderThreadId.make(
    "provider-thread:rollback-inactive-provider-thread:requested",
  );
  const activeProviderThreadId = ProviderThreadId.make(
    "provider-thread:rollback-inactive-provider-thread:active",
  );
  const providerSessionId = ProviderSessionId.make(
    "provider-session:rollback-inactive-provider-thread",
  );
  const checkpointId = CheckpointId.make("checkpoint:rollback-inactive-provider-thread");
  const scopeId = CheckpointScopeId.make("checkpoint-scope:rollback-inactive-provider-thread");
  const providerInstanceId = ProviderInstanceId.make("provider_rollback_inactive_provider_thread");
  const restore = vi.fn(() => Effect.die("checkpoint restore must not run"));
  const open = vi.fn(() => Effect.die("provider session open must not run"));
  const resolveRuntimePolicy = vi.fn(() => Effect.die("runtime policy resolution must not run"));
  const projection = {
    thread: {
      worktreePath: null,
      activeProviderThreadId,
      modelSelection: { instanceId: providerInstanceId, model: "test-model" },
    },
    providerThreads: [
      {
        id: requestedProviderThreadId,
        providerSessionId,
        providerInstanceId,
      },
    ],
    checkpoints: [{ id: checkpointId, scopeId, status: "ready" }],
    checkpointScopes: [{ id: scopeId, cwd: process.cwd() }],
    runs: [],
    attempts: [],
    providerTurns: [],
  } as unknown as OrchestrationV2ThreadProjection;
  const layerTest = layerCheckpointRollbackService.pipe(
    Layer.provide(
      Layer.mergeAll(
        ThreadCommandExecutor.layer,
        Layer.mock(CheckpointService.CheckpointServiceV2)({ restore }),
        Layer.mock(EventSink.EventSinkV2)({}),
        IdAllocator.layer,
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getOpenProposedPlans: () => Effect.succeed([]),
          getThreadRecords: () =>
            Effect.succeed({ ...projection, runtimeRequests: [], turnItems: [], subagents: [] }),
          getChatFolders: () => Effect.succeed([]),
        }),
        Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({ open }),
        Layer.mock(RuntimePolicy.RuntimePolicyV2)({ resolve: resolveRuntimePolicy }),
      ),
    ),
  );

  return Effect.gen(function* () {
    const service = yield* CheckpointRollbackService.CheckpointRollbackServiceV2;
    const error = yield* service
      .execute({
        requestId: "rewind",
        threadId,
        providerThreadId: requestedProviderThreadId,
        checkpointId,
        scopeId,
      })
      .pipe(Effect.flip);

    assert.equal(error.reason, "active-provider-changed");
    assert.equal(
      error.message,
      `Active provider changed before rollback target ${checkpointId} could execute on thread ${threadId}.`,
    );
    assert.equal(error.cause, undefined);
    assert.equal(resolveRuntimePolicy.mock.calls.length, 0);
    assert.equal(open.mock.calls.length, 0);
    assert.equal(restore.mock.calls.length, 0);
  }).pipe(Effect.provide(layerTest));
});

it.effect("rejects a rollback when provider selection changed before execution", () => {
  const threadId = ThreadId.make("thread:rollback-provider-selection-changed");
  const providerThreadId = ProviderThreadId.make(
    "provider-thread:rollback-provider-selection-changed",
  );
  const providerSessionId = ProviderSessionId.make(
    "provider-session:rollback-provider-selection-changed",
  );
  const checkpointId = CheckpointId.make("checkpoint:rollback-provider-selection-changed");
  const scopeId = CheckpointScopeId.make("checkpoint-scope:rollback-provider-selection-changed");
  const originalProviderInstanceId = ProviderInstanceId.make(
    "provider_rollback_provider_selection_changed_original",
  );
  const selectedProviderInstanceId = ProviderInstanceId.make(
    "provider_rollback_provider_selection_changed_selected",
  );
  const restore = vi.fn(() => Effect.die("checkpoint restore must not run"));
  const open = vi.fn(() => Effect.die("provider session open must not run"));
  const resolveRuntimePolicy = vi.fn(() => Effect.die("runtime policy resolution must not run"));
  const projection = {
    thread: {
      worktreePath: process.cwd(),
      activeProviderThreadId: providerThreadId,
      modelSelection: { instanceId: selectedProviderInstanceId, model: "test-model" },
    },
    providerThreads: [
      {
        id: providerThreadId,
        providerSessionId,
        providerInstanceId: originalProviderInstanceId,
      },
    ],
    checkpoints: [{ id: checkpointId, scopeId, status: "ready" }],
    checkpointScopes: [{ id: scopeId, cwd: process.cwd() }],
    runs: [],
    attempts: [],
    providerTurns: [],
  } as unknown as OrchestrationV2ThreadProjection;
  const layerTest = layerCheckpointRollbackService.pipe(
    Layer.provide(
      Layer.mergeAll(
        ThreadCommandExecutor.layer,
        Layer.mock(CheckpointService.CheckpointServiceV2)({ restore }),
        Layer.mock(EventSink.EventSinkV2)({}),
        IdAllocator.layer,
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getOpenProposedPlans: () => Effect.succeed([]),
          getThreadRecords: () =>
            Effect.succeed({ ...projection, runtimeRequests: [], turnItems: [], subagents: [] }),
          getChatFolders: () => Effect.succeed([]),
        }),
        Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({ open }),
        Layer.mock(RuntimePolicy.RuntimePolicyV2)({ resolve: resolveRuntimePolicy }),
      ),
    ),
  );

  return Effect.gen(function* () {
    const service = yield* CheckpointRollbackService.CheckpointRollbackServiceV2;
    const error = yield* service
      .execute({
        requestId: "rewind",
        threadId,
        providerThreadId,
        checkpointId,
        scopeId,
      })
      .pipe(Effect.flip);

    assert.equal(error.reason, "active-provider-changed");
    assert.equal(
      error.message,
      `Active provider changed before rollback target ${checkpointId} could execute on thread ${threadId}.`,
    );
    assert.equal(error.cause, undefined);
    assert.equal(resolveRuntimePolicy.mock.calls.length, 0);
    assert.equal(open.mock.calls.length, 0);
    assert.equal(restore.mock.calls.length, 0);
  }).pipe(Effect.provide(layerTest));
});

it.effect("rejects an unavailable rollback target before opening a session", () => {
  const threadId = ThreadId.make("thread:rollback-provider-turn-unavailable");
  const providerThreadId = ProviderThreadId.make(
    "provider-thread:rollback-provider-turn-unavailable",
  );
  const providerSessionId = ProviderSessionId.make(
    "provider-session:rollback-provider-turn-unavailable",
  );
  const checkpointId = CheckpointId.make("checkpoint:rollback-provider-turn-unavailable");
  const scopeId = CheckpointScopeId.make("checkpoint-scope:rollback-provider-turn-unavailable");
  const providerInstanceId = ProviderInstanceId.make("provider_rollback_provider_turn_unavailable");
  const restore = vi.fn(() => Effect.die("checkpoint restore must not run"));
  const open = vi.fn(() => Effect.die("provider session open must not run"));
  const projection = {
    thread: {
      worktreePath: "/tmp/missing-invalid-rollback-worktree",
      branch: "feature/rollback",
      activeProviderThreadId: providerThreadId,
      modelSelection: { instanceId: providerInstanceId, model: "test-model" },
    },
    providerThreads: [{ id: providerThreadId, providerSessionId, providerInstanceId }],
    providerSessions: [],
    checkpoints: [{ id: checkpointId, scopeId, status: "ready", appRunOrdinal: 1 }],
    checkpointScopes: [{ id: scopeId, cwd: process.cwd() }],
    runs: [],
    attempts: [],
    providerTurns: [],
  } as unknown as OrchestrationV2ThreadProjection;
  const layerTest = layerCheckpointRollbackService.pipe(
    Layer.provide(
      Layer.mergeAll(
        ThreadCommandExecutor.layer,
        Layer.mock(CheckpointService.CheckpointServiceV2)({ restore }),
        Layer.mock(EventSink.EventSinkV2)({}),
        IdAllocator.layer,
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getOpenProposedPlans: () => Effect.succeed([]),
          getThreadRecords: () =>
            Effect.succeed({ ...projection, runtimeRequests: [], turnItems: [], subagents: [] }),
          getChatFolders: () => Effect.succeed([]),
        }),
        Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
          open,
        }),
        Layer.mock(RuntimePolicy.RuntimePolicyV2)({
          resolve: () => Effect.succeed({} as never),
        }),
      ),
    ),
  );

  return Effect.gen(function* () {
    const service = yield* CheckpointRollbackService.CheckpointRollbackServiceV2;
    const error = yield* service
      .execute({
        requestId: "rewind",
        threadId,
        providerThreadId,
        checkpointId,
        scopeId,
        restoreFiles: false,
      })
      .pipe(Effect.flip);
    assert.equal(open.mock.calls.length, 0);
    assert.equal(error.reason, "provider-turn-unavailable");
    assert.equal(
      error.message,
      `Provider turn for rollback target ${checkpointId} is unavailable on provider thread ${providerThreadId}.`,
    );
    assert.equal(error.cause, undefined);
    assert.equal(restore.mock.calls.length, 0);
  }).pipe(Effect.provide(layerTest));
});

it.effect.each([
  { order: "normal", restoreFiles: true },
  { order: "cleanup-first", restoreFiles: true },
  { order: "cleanup-first", restoreFiles: false },
  { order: "rollback-first", restoreFiles: true },
])("locks rollback with %s", ({ order, restoreFiles }) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const workspaceRoot = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-rollback-" });
    const worktreePath = path.join(workspaceRoot, "worktree");
    yield* fileSystem.makeDirectory(worktreePath);
    const threadId = ThreadId.make("rollback-worktree");
    const projectId = ProjectId.make("rollback-worktree-project");
    const providerThreadId = ProviderThreadId.make("rollback-worktree-provider-thread");
    const providerSessionId = ProviderSessionId.make("rollback-worktree-provider-session");
    const providerInstanceId = ProviderInstanceId.make("rollback-worktree-provider-instance");
    const checkpointId = CheckpointId.make("rollback-worktree-checkpoint");
    const scopeId = CheckpointScopeId.make("rollback-worktree-scope");
    const branch = "feature/rollback";
    const release = Deferred.makeUnsafe<void>();
    const openEntered = Deferred.makeUnsafe<void>();
    const calls: string[] = [];
    let cleanupEntered = false;
    const providerThread = { id: providerThreadId, providerSessionId, providerInstanceId };
    const projection = {
      thread: {
        id: threadId,
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
        projectId,
        worktreePath,
        branch,
        activeProviderThreadId: providerThreadId,
        modelSelection: { instanceId: providerInstanceId, model: "test-model" },
      },
      providerThreads: [providerThread],
      providerSessions: [],
      checkpoints: [{ id: checkpointId, scopeId, status: "ready", appRunOrdinal: 0 }],
      checkpointScopes: [{ id: scopeId, cwd: worktreePath }],
      runs: [],
      attempts: [],
      nodes: [],
      providerTurns: [],
    } as unknown as OrchestrationV2ThreadProjection;
    const testLayer = CheckpointRollbackService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          ThreadCommandExecutor.layer,
          NodeServices.layer,
          Layer.mock(ProjectStore.ProjectStoreV2)({
            get: (id) => {
              assert.equal(id, projectId);
              return Effect.succeed(Option.some({ workspaceRoot } as never));
            },
          }),
          Layer.mock(GitWorkflow.GitWorkflowService)({
            pruneWorktrees: (input) =>
              Effect.sync(() => {
                // Another chat's checkout may be on a drive that is not plugged in.
                assert.deepEqual(input, {
                  cwd: workspaceRoot,
                  only: { path: worktreePath, branch },
                });
                calls.push("prune");
              }),
            createWorktree: (input) =>
              Effect.gen(function* () {
                assert.deepEqual(input, {
                  cwd: workspaceRoot,
                  refName: branch,
                  path: worktreePath,
                });
                calls.push("create");
                yield* fileSystem.makeDirectory(worktreePath).pipe(Effect.orDie);
                return {} as never;
              }),
          }),
          Layer.mock(CheckpointService.CheckpointServiceV2)({
            restore: () =>
              Effect.gen(function* () {
                assert.isTrue(yield* fileSystem.exists(worktreePath).pipe(Effect.orDie));
                calls.push("files");
                return null;
              }),
          }),
          Layer.mock(EventSink.EventSinkV2)({
            write: () =>
              Effect.sync(() => {
                calls.push("projection");
                return [];
              }),
          }),
          IdAllocator.layer,
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getOpenProposedPlans: () => Effect.succeed([]),
            getThreadRecords: () =>
              Effect.succeed({ ...projection, runtimeRequests: [], turnItems: [], subagents: [] }),
            getChatFolders: () => Effect.succeed([]),
          }),
          Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
            open: (input) =>
              Effect.gen(function* () {
                assert.equal(input.runtimePolicy.cwd, worktreePath);
                if (!(yield* fileSystem.exists(worktreePath).pipe(Effect.orDie))) {
                  return yield* new ProviderWorkspaceMissingError({ threadId, cwd: worktreePath });
                }
                calls.push("session");
                yield* Deferred.succeed(openEntered, undefined);
                if (order === "rollback-first") yield* Deferred.await(release);
                return {} as never;
              }),
          }),
          Layer.mock(RuntimePolicy.RuntimePolicyV2)({
            resolve: ({ thread }) => {
              assert.equal(thread.worktreePath, worktreePath);
              return Effect.succeed({ cwd: thread.worktreePath } as never);
            },
          }),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const service = yield* CheckpointRollbackService.CheckpointRollbackServiceV2;
      const cleanupEffect = withWorkspaceLease(
        worktreePath,
        Effect.gen(function* () {
          cleanupEntered = true;
          if (order === "cleanup-first") yield* Deferred.await(release);
          yield* fileSystem.remove(worktreePath, { recursive: true, force: true });
          calls.push("cleanup");
        }),
      );
      const cleanup =
        order === "cleanup-first"
          ? yield* cleanupEffect.pipe(Effect.forkChild({ startImmediately: true }))
          : undefined;
      const rollback = yield* service
        .execute({
          requestId: "rewind",
          threadId,
          providerThreadId,
          checkpointId,
          scopeId,
          restoreFiles,
        })
        .pipe(Effect.forkChild({ startImmediately: true }));
      if (order === "cleanup-first") assert.deepEqual(calls, []);
      if (order === "rollback-first") yield* Deferred.await(openEntered);
      const laterCleanup =
        order === "rollback-first"
          ? yield* cleanupEffect.pipe(Effect.forkChild({ startImmediately: true }))
          : undefined;
      if (order === "rollback-first") assert.isFalse(cleanupEntered);
      yield* Deferred.succeed(release, undefined);
      if (cleanup !== undefined) yield* Fiber.join(cleanup);
      yield* Fiber.join(rollback);
      if (laterCleanup !== undefined) yield* Fiber.join(laterCleanup);
      const rollbackCalls = restoreFiles
        ? ["session", "files", "projection"]
        : ["session", "projection"];
      assert.deepEqual(
        calls,
        order === "cleanup-first"
          ? ["cleanup", "prune", "create", ...rollbackCalls]
          : order === "rollback-first"
            ? [...rollbackCalls, "cleanup"]
            : rollbackCalls,
      );
    }).pipe(Effect.provide(testLayer));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect.each([
  { restoreFiles: true, shared: "none" },
  { restoreFiles: false, shared: "root" },
  { restoreFiles: true, shared: "root" },
  { restoreFiles: true, shared: "worktree" },
  { restoreFiles: false, shared: "worktree" },
  { restoreFiles: true, shared: "historical" },
  { restoreFiles: false, shared: "none", targetOrdinal: 1 },
  { restoreFiles: false, shared: "none", targetOrdinal: 1, interruptedRun: true },
  {
    restoreFiles: false,
    shared: "none",
    targetOrdinal: 1,
    interruptedRun: true,
    capture: "before",
  },
  {
    restoreFiles: false,
    shared: "none",
    targetOrdinal: 1,
    interruptedRun: true,
    capture: "during",
  },
  { restoreFiles: false, shared: "none", targetOrdinal: 1, multipleTurns: true },
  // The first turn's checkpoint was lost, and the files the second one started with replaced it.
  // Only the second turn goes, not the whole chat.
  { restoreFiles: true, shared: "none", targetOrdinal: 1, turnStart: true },
  // No git repository: every checkpoint is missing, so only the conversation
  // rewinds, even past a stopped run and in a shared folder.
  { restoreFiles: undefined, shared: "root", checkpointStatus: "missing" },
  { restoreFiles: true, shared: "worktree", checkpointStatus: "missing", targetOrdinal: 1 },
  {
    restoreFiles: undefined,
    shared: "none",
    checkpointStatus: "missing",
    targetOrdinal: 1,
    interruptedRun: true,
  },
])(
  "rewinds safely with %s",
  ({
    restoreFiles,
    shared,
    targetOrdinal = 0,
    multipleTurns = false,
    checkpointStatus = "ready",
    capture,
    interruptedRun = false,
    turnStart = false,
  }) => {
    const discardedRoots = (targetOrdinal === 0 ? [1, 2] : [2]).map((ordinal) =>
      NodeId.make(`root-${ordinal}`),
    );
    const restoresFiles = checkpointStatus === "ready" && restoreFiles !== false;
    const request = {
      requestId: "rewind",
      threadId: ThreadId.make("rewind-files"),
      providerThreadId: ProviderThreadId.make("rewind-provider"),
      checkpointId: CheckpointId.make("rewind-start"),
      scopeId: CheckpointScopeId.make("rewind-scope"),
      ...(restoreFiles === undefined ? {} : { restoreFiles }),
    };
    const threadId = ThreadId.make("rewind-files");
    const providerThreadId = ProviderThreadId.make("rewind-provider");
    const providerSessionId = ProviderSessionId.make("rewind-session");
    const instanceId = ProviderInstanceId.make("rewind-instance");
    const checkpointId = CheckpointId.make("rewind-start");
    const scopeId = CheckpointScopeId.make("rewind-scope");
    const calls: string[] = [];
    let lockedThreads = Effect.succeed<ReadonlyArray<ThreadId>>([]);
    const layerThreadCommands = Layer.effect(
      ThreadCommandExecutor.ThreadCommandExecutor,
      Effect.tap(KeyedLock.make<ThreadId>(), (lock) =>
        Effect.sync(() => {
          lockedThreads = lock.activeKeys;
        }),
      ),
    );
    const providerThread = {
      id: providerThreadId,
      contextUsage: { usedTokens: 365_671, maxTokens: 475_000 },
      providerSessionId,
      providerInstanceId: instanceId,
    };
    const projection = {
      thread: {
        id: threadId,
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
        worktreePath: shared === "root" ? null : process.cwd(),
        activeProviderThreadId: providerThreadId,
        modelSelection: { instanceId, model: "test" },
      },
      providerThreads: [providerThread],
      providerSessions: [],
      // Turn 3 remains in the audit history after an earlier rollback.
      providerTurns: [
        ...(multipleTurns
          ? [
              {
                id: "turn-0",
                providerThreadId,
                runAttemptId: "attempt-1",
                ordinal: 0,
                status: "completed",
              },
            ]
          : []),
        ...[1, 2, 3].map((ordinal) => ({
          id: `turn-${ordinal}`,
          providerThreadId,
          runAttemptId: `attempt-${ordinal}`,
          ordinal,
          status: "completed",
        })),
      ],
      nodes: [1, 2, 3].map((ordinal) => ({ id: `root-${ordinal}` })),
      attempts: [1, 2, 3].map((ordinal) => ({ id: `attempt-${ordinal}`, runId: `run-${ordinal}` })),
      checkpoints: [
        {
          id: checkpointId,
          scopeId,
          status: checkpointStatus,
          ref: CheckpointRef.make("refs/t3/kept"),
          ordinalWithinScope: targetOrdinal,
          appRunOrdinal: turnStart ? null : targetOrdinal || null,
        },
      ],
      checkpointScopes: [{ id: scopeId, cwd: process.cwd() }],
      runs: [1, 2, 3].map((ordinal) => ({
        id: `run-${ordinal}`,
        ordinal,
        status:
          ordinal === 3
            ? "rolled_back"
            : ordinal === 2 && interruptedRun
              ? "interrupted"
              : "completed",
        checkpointId: null,
        rootNodeId: `root-${ordinal}`,
        activeAttemptId: `attempt-${ordinal}`,
      })),
    } as unknown as OrchestrationV2ThreadProjection;
    const captured = {
      ...projection.checkpoints[0]!,
      id: CheckpointId.make("rewind-captured"),
      appRunOrdinal: 2,
    };
    const withCapture = {
      ...projection,
      checkpoints: [...projection.checkpoints, captured],
      runtimeRequests: [],
      subagents: [],
      turnItems: [],
    };
    const layerTest = layerCheckpointRollbackService.pipe(
      Layer.provide(
        Layer.mergeAll(
          layerThreadCommands,
          Layer.mock(CheckpointService.CheckpointServiceV2)({
            deleteStaleRefs: ({ checkpoints, keptRef, filesKept }) =>
              Effect.sync(() => {
                assert.equal(keptRef, "refs/t3/kept");
                assert.equal(filesKept, !restoresFiles);
                assert.deepEqual(checkpoints, capture ? [captured] : []);
                calls.push("cleanup");
              }),
            restore: () =>
              Effect.sync(() => {
                calls.push("files");
                return null;
              }),
          }),
          Layer.mock(EventSink.EventSinkV2)({
            write: ({ events }) =>
              Effect.map(lockedThreads, (locked) => {
                // A thread command that planned against the old provider thread
                // must not commit after this and undo the rollback.
                assert.include(locked, threadId);
                assert.ok(
                  events.some(
                    (event) =>
                      event.type === "run.updated" && event.payload.status === "rolled_back",
                  ),
                );
                assert.deepEqual(
                  events.flatMap((event) =>
                    event.type === "node.updated" && event.payload.status === "rolled_back"
                      ? [event.nodeId]
                      : [],
                  ),
                  discardedRoots,
                );
                if (capture) {
                  assert.isTrue(
                    events.some(
                      (event) =>
                        event.type === "checkpoint.captured" &&
                        event.payload.id === captured.id &&
                        event.payload.status === "stale",
                    ),
                  );
                }
                assert.deepEqual(
                  events.flatMap((event) =>
                    event.type === "plan.updated" ? [[event.payload.id, event.payload.status]] : [],
                  ),
                  (targetOrdinal === 0 ? [1, 2] : [2]).map((run) => [`plan-${run}`, "superseded"]),
                );
                const updated = events.find((event) => event.type === "provider-thread.updated");
                assert.isNull(updated?.payload.contextUsage);
                calls.push("projection");
                return [];
              }),
          }),
          IdAllocator.layer,
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getThreadRecords: (_threadId, fields, filter) => {
              if (capture === "before" || (capture === "during" && calls.includes("provider"))) {
                return Effect.succeed(withCapture);
              }
              if (fields.some((field) => field === "turnItems"))
                return Effect.succeed({
                  ...projection,
                  runtimeRequests: [],
                  turnItems: [],
                  subagents: [],
                });
              if (!fields.some((field) => field === "nodes")) return Effect.succeed(projection);
              // Large threads cannot afford a full history read to rewind a single turn.
              assert.sameMembers([...(filter?.nodeIds ?? [])], discardedRoots);
              return Effect.succeed({
                ...projection,
                nodes: projection.nodes.filter((node) => filter?.nodeIds?.includes(node.id)),
              });
            },
            getOpenProposedPlans: () =>
              Effect.succeed(
                [1, 2].map((run) => ({
                  id: PlanId.make(`plan-${run}`),
                  threadId,
                  runId: RunId.make(`run-${run}`),
                  nodeId: NodeId.make(`root-${run}`),
                  status: "active" as const,
                  kind: "proposed_plan" as const,
                  markdown: "# Plan",
                })),
              ),
            getThreadProviderContext: () => Effect.succeed({ providerSessions: [] } as never),
            getCheckpointContext: () =>
              Effect.succeed({
                checkpointScopes: [{ cwd: process.cwd() }],
                runs: [],
                checkpoints: [],
              } as never),
            getChatFolders: () =>
              Effect.succeed(
                shared === "worktree" || shared === "historical"
                  ? [
                      {
                        projectId: ProjectId.make("other-project"),
                        // A chat that moved on still has checkpoints of this folder.
                        folder: process.cwd(),
                        threadIds: [ThreadId.make("other-thread")],
                      },
                    ]
                  : [],
              ),
            getThreadShell: () =>
              Effect.succeed({
                id: ThreadId.make("other-thread"),
                deletedAt: null,
                worktreePath: shared === "worktree" ? process.cwd() : null,
                lineage: {
                  parentThreadId: null,
                  relationshipToParent: null,
                  rootThreadId: ThreadId.make("other-thread"),
                },
              } as never),
          }),
          Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
            open: () =>
              Effect.succeed({
                rollbackThread: (input: ProviderAdapter.ProviderAdapterV2RollbackThreadInput) =>
                  Effect.gen(function* () {
                    const removed = yield* resolveCodexRollbackTurns(input);
                    assert.equal(removed.length, 2 - targetOrdinal);
                    calls.push("provider");
                    return { providerThread };
                  }),
              } as never),
          }),
          Layer.mock(RuntimePolicy.RuntimePolicyV2)({ resolve: () => Effect.succeed({} as never) }),
        ),
      ),
    );
    return Effect.gen(function* () {
      const service = yield* CheckpointRollbackService.CheckpointRollbackServiceV2;
      if (restoresFiles && shared !== "none") {
        const error = yield* Effect.flip(service.execute(request));
        assert.equal(error.reason, "shared-workspace");
        assert.deepEqual(calls, []);
        return;
      }
      yield* service.execute(request);
      assert.deepEqual(calls, [
        ...(restoresFiles ? ["files"] : []),
        "provider",
        "projection",
        ...(capture || (targetOrdinal > 0 && checkpointStatus === "ready") ? ["cleanup"] : []),
      ]);
    }).pipe(Effect.provide(layerTest));
  },
);

/** A rewind to the start of a chat with one turn, whose files and provider fail as told. */
const rewindWithFailures = (
  fails: {
    files?: boolean | Error;
    provider?: boolean;
    "other agent"?: boolean;
    cleanup?: boolean;
  },
  /** The turn's own checkpoint, and the turn as the attempt finds it. */
  turn: { checkpoint?: "ready" | "stale"; run?: "completed" | "rolled_back" } = {},
  change: (projection: OrchestrationV2ThreadProjection) => object = () => ({}),
) => {
  const calls: string[] = [];
  const threadId = ThreadId.make("rewind-failure");
  const providerThreadId = ProviderThreadId.make("rewind-failure-provider");
  const instanceId = ProviderInstanceId.make("rewind-failure-instance");
  const scopeId = CheckpointScopeId.make("rewind-failure-scope");
  const checkpointId = CheckpointId.make("rewind-failure-start");
  const providerThread = {
    id: providerThreadId,
    providerSessionId: ProviderSessionId.make("rewind-failure-session"),
    providerInstanceId: instanceId,
    nativeThreadRef: { nativeId: "native" },
  };
  const projection = {
    thread: {
      id: threadId,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
      worktreePath: process.cwd(),
      activeProviderThreadId: providerThreadId,
      modelSelection: { instanceId, model: "test" },
    },
    providerThreads: [providerThread],
    providerSessions: [],
    providerTurns: [],
    nodes: [],
    attempts: [],
    checkpoints: [
      { id: checkpointId, scopeId, status: "ready", appRunOrdinal: null },
      ...(turn.checkpoint === undefined
        ? []
        : [{ id: "rewound", scopeId, status: turn.checkpoint, runId: "run-1", appRunOrdinal: 1 }]),
    ],
    checkpointScopes: [{ id: scopeId, cwd: process.cwd() }],
    runs: [{ id: "run-1", ordinal: 1, status: turn.run ?? "completed", rootNodeId: null }],
    runtimeRequests: [],
    subagents: [],
    turnItems: [],
  } as unknown as OrchestrationV2ThreadProjection;
  const step = (name: "files" | "provider" | "other agent" | "cleanup") =>
    Effect.suspend(() => {
      calls.push(name);
      const failure = fails[name] === true ? new Error(`${name} failed`) : fails[name];
      return failure ? Effect.fail(failure as never) : Effect.void;
    });
  const layerTest = layerCheckpointRollbackService.pipe(
    Layer.provide(
      Layer.mergeAll(
        ThreadCommandExecutor.layer,
        IdAllocator.layer,
        Layer.mock(CheckpointService.CheckpointServiceV2)({
          restore: () =>
            step("files").pipe(Effect.as(Effect.sync(() => void calls.push("put back")))),
          deleteStaleRefs: ({ checkpoints }) =>
            Effect.suspend(() => {
              assert.deepEqual(
                checkpoints.map(({ id }) => String(id)),
                ["rewound"],
              );
              return step("cleanup");
            }),
        }),
        Layer.mock(EventSink.EventSinkV2)({
          write: () => Effect.sync(() => (calls.push("projection"), [])),
        }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getOpenProposedPlans: () => Effect.succeed([]),
          getThreadRecords: () => Effect.succeed({ ...projection, ...change(projection) }),
          getChatFolders: () => Effect.succeed([]),
          getShellSnapshot: () =>
            Effect.succeed({
              schemaVersion: 1,
              snapshotSequence: 0,
              threads: [],
              archivedThreads: [],
            }),
        }),
        Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
          open: () =>
            Effect.succeed({
              rollbackThread: ({
                providerThread: rewound,
              }: ProviderAdapter.ProviderAdapterV2RollbackThreadInput) =>
                step(rewound.id === providerThreadId ? "provider" : "other agent").pipe(
                  Effect.as({ providerThread: rewound }),
                ),
            } as never),
        }),
        Layer.mock(RuntimePolicy.RuntimePolicyV2)({ resolve: () => Effect.succeed({} as never) }),
      ),
    ),
  );
  const request = {
    requestId: "rewind-failure-request",
    threadId,
    providerThreadId,
    checkpointId,
    scopeId,
    setFilesRestored: (restored: boolean) =>
      Effect.sync(() => void calls.push(restored ? "noted" : "note removed")),
  };
  return { calls, request, layerTest };
};

/** The chat's turns: which agent answered each, and which of them are kept. */
const answeredBy =
  (agents: ReadonlyArray<"provider" | "other agent">, undone = 0) =>
  (projection: OrchestrationV2ThreadProjection) => {
    const [first] = projection.providerThreads;
    const other = {
      ...first!,
      id: ProviderThreadId.make("other-agent"),
      providerInstanceId: ProviderInstanceId.make("other-instance"),
    };
    const threadOf = (agent: string) => (agent === "provider" ? first!.id : other.id);
    return {
      providerThreads: [first, other],
      runs: agents.map((agent, index) => ({
        id: `run-${index + 1}`,
        ordinal: index + 1,
        status: index < agents.length - undone ? "completed" : "rolled_back",
        rootNodeId: null,
        activeAttemptId: `attempt-${index + 1}`,
        providerThreadId: threadOf(agent),
        checkpointId: `checkpoint-${index + 1}`,
      })),
      attempts: agents.map((_, index) => ({
        id: `attempt-${index + 1}`,
        runId: `run-${index + 1}`,
      })),
      providerTurns: agents.map((agent, index) => ({
        id: `turn-${index + 1}`,
        ordinal: index + 1,
        runAttemptId: `attempt-${index + 1}`,
        providerThreadId: threadOf(agent),
      })),
      // The rewind goes back to after the first turn.
      checkpoints: projection.checkpoints.map((checkpoint, index) => ({
        ...checkpoint,
        appRunOrdinal: index + 1,
      })),
    };
  };

it.effect("rewinding a long chat does not scan its history for every discarded run", () => {
  const history = answeredBy(Array(100).fill("provider"));
  let reads = 0;
  const { calls, request, layerTest } = rewindWithFailures({}, {}, (projection) => {
    const records = history(projection);
    return {
      ...records,
      attempts: records.attempts.map((attempt) => ({
        ...attempt,
        get runId() {
          reads++;
          return attempt.runId;
        },
      })),
      providerTurns: records.providerTurns.map((turn) => ({
        ...turn,
        get runAttemptId() {
          reads++;
          return turn.runAttemptId;
        },
      })),
    };
  });
  return Effect.gen(function* () {
    const service = yield* CheckpointRollbackService.CheckpointRollbackServiceV2;
    yield* service.execute({ ...request, restoreFiles: false });
    assert.deepEqual(calls, ["provider", "projection"]);
    assert.isBelow(reads, 1_000);
  }).pipe(Effect.provide(layerTest));
});

it.effect("the Git status and file list are read again after a rewind that restored files", () => {
  const { calls, request, layerTest } = rewindWithFailures({});
  const asked: Array<object> = [];
  const layerObserver = Layer.succeed(RunFinalization.RunFinalizationObserver, {
    refresh: (input) =>
      Effect.sync(() => {
        assert.include(calls, "projection");
        asked.push(input);
      }),
    refreshAfterTurn: () => Effect.void,
  });
  return Effect.gen(function* () {
    const service = yield* CheckpointRollbackService.CheckpointRollbackServiceV2;
    yield* service.execute({ ...request, restoreFiles: false });
    yield* Effect.yieldNow;
    assert.deepEqual(asked, []);
    yield* service.execute(request);
    yield* Effect.yieldNow;
    assert.deepEqual(asked, [{ cwd: process.cwd(), threadId: request.threadId }]);
  }).pipe(Effect.provide(layerTest.pipe(Layer.provide(layerObserver))));
});

it.effect("puts the files back when one of the agents a rewind concerns refuses", () => {
  const fails = { "other agent": true };
  const { calls, request, layerTest } = rewindWithFailures(
    fails,
    {},
    answeredBy(["other agent", "other agent", "provider"]),
  );
  return Effect.gen(function* () {
    const service = yield* CheckpointRollbackService.CheckpointRollbackServiceV2;
    yield* Effect.flip(service.execute({ ...request, willRetry: true }));
    assert.deepEqual(calls[0], "files");
    assert.include(calls, "other agent");
    assert.notInclude(calls.splice(0), "put back");
    yield* Effect.flip(service.execute({ ...request, willRetry: false }));
    assert.deepEqual(calls.splice(0).slice(-3), ["other agent", "note removed", "put back"]);

    fails["other agent"] = false;
    yield* service.execute(request);
    assert.sameMembers(calls, ["files", "noted", "provider", "other agent", "projection"]);
    assert.deepEqual(calls.slice(0, 2), ["files", "noted"]);
  }).pipe(Effect.provide(layerTest));
});

it.effect("a rewind goes on when an agent the chat left long before refuses", () => {
  const { calls, request, layerTest } = rewindWithFailures(
    { "other agent": true },
    {},
    answeredBy(["provider", "other agent", "provider"]),
  );
  return Effect.gen(function* () {
    const service = yield* CheckpointRollbackService.CheckpointRollbackServiceV2;
    yield* service.execute(request);
    assert.deepEqual(calls, ["files", "noted", "provider", "other agent", "projection"]);
  }).pipe(Effect.provide(layerTest));
});

it.effect("cleans up after a saved rewind that left the chat with another agent", () => {
  const { calls, request, layerTest } = rewindWithFailures(
    {},
    { checkpoint: "stale" },
    (projection) => ({
      ...answeredBy(["other agent", "provider"], 1)(projection),
      thread: { ...projection.thread, activeProviderThreadId: "other-agent" },
    }),
  );
  return Effect.gen(function* () {
    const service = yield* CheckpointRollbackService.CheckpointRollbackServiceV2;
    yield* service.execute({ ...request, filesRestored: true });
    assert.deepEqual(calls, ["projection", "cleanup"]);
  }).pipe(Effect.provide(layerTest));
});

it.effect("leaves the provider's conversation alone when the files cannot be restored", () => {
  const fails: { files: boolean | Error } = { files: true };
  const { calls, request, layerTest } = rewindWithFailures(fails);
  return Effect.gen(function* () {
    const service = yield* CheckpointRollbackService.CheckpointRollbackServiceV2;
    const error = yield* Effect.flip(service.execute(request));
    // The turns stay on screen, so Codex must not have dropped them.
    assert.deepEqual(calls, ["files"]);
    // Nor is it to blame: the provider was never asked.
    assert.equal(
      CheckpointRollbackService.rollbackFailureMessage(Cause.fail(error)),
      CheckpointRollbackService.FILES_NOT_RESTORED_MESSAGE,
    );
    fails.files = new CheckpointService.CheckpointRestoreError({
      scopeId: request.scopeId,
      checkpointId: request.checkpointId,
      cause: CheckpointService.OTHER_FOLDER_RESTORE_MESSAGE,
    });
    assert.equal(
      CheckpointRollbackService.rollbackFailureMessage(
        Cause.fail(yield* Effect.flip(service.execute(request))),
      ),
      CheckpointService.OTHER_FOLDER_RESTORE_MESSAGE,
    );
  }).pipe(Effect.provide(layerTest));
});

it.effect("puts the files back once the provider has refused for the last time", () => {
  const fails = { provider: true };
  const { calls, request, layerTest } = rewindWithFailures(fails);
  return Effect.gen(function* () {
    const service = yield* CheckpointRollbackService.CheckpointRollbackServiceV2;
    yield* Effect.flip(service.execute({ ...request, willRetry: true }));
    assert.deepEqual(calls.splice(0), ["files", "noted", "provider"]);
    // The next attempt finds the files as they should be, even if that was never stored.
    yield* Effect.flip(service.execute({ ...request, willRetry: true }));
    assert.deepEqual(calls.splice(0), ["provider"]);
    const error = yield* Effect.flip(service.execute({ ...request, willRetry: false }));
    assert.deepEqual(calls.splice(0), ["provider", "note removed", "put back"]);
    assert.equal(
      CheckpointRollbackService.rollbackFailureMessage(Cause.fail(error)),
      CheckpointRollbackService.ROLLBACK_FAILED_MESSAGE,
    );

    fails.provider = false;
    yield* service.execute(request);
    assert.deepEqual(calls.splice(0), ["files", "noted", "provider", "projection"]);
  }).pipe(Effect.provide(layerTest));
});

it.effect("finishes a rewind after a restart without touching files restored before it", () => {
  const fails = { provider: true };
  const { calls, request, layerTest } = rewindWithFailures(fails);
  return Effect.gen(function* () {
    const service = yield* CheckpointRollbackService.CheckpointRollbackServiceV2;
    // Edits made since the restart stay, also when the provider refuses for good.
    yield* Effect.flip(service.execute({ ...request, filesRestored: true, willRetry: false }));
    assert.deepEqual(calls.splice(0), ["provider"]);
    fails.provider = false;
    yield* service.execute({ ...request, filesRestored: true });
    assert.deepEqual(calls.splice(0), ["provider", "projection"]);
  }).pipe(Effect.provide(layerTest));
});

it.effect("a rewind cut off before its cleanup deletes the snapshots of the rewound turns", () => {
  // The first attempt had published the rewind: the turn is gone and its checkpoint is stale.
  const { calls, request, layerTest } = rewindWithFailures(
    {},
    { checkpoint: "stale", run: "rolled_back" },
  );
  return Effect.gen(function* () {
    const service = yield* CheckpointRollbackService.CheckpointRollbackServiceV2;
    yield* service.execute({ ...request, filesRestored: true });
    // Left behind, the next turn would take it for the files it starts from.
    assert.deepEqual(calls, ["projection", "cleanup"]);
  }).pipe(Effect.provide(layerTest));
});

it.effect("tries again when the snapshots of the rewound turns cannot be deleted", () => {
  const { calls, request, layerTest } = rewindWithFailures(
    { cleanup: true },
    { checkpoint: "ready" },
  );
  return Effect.gen(function* () {
    const service = yield* CheckpointRollbackService.CheckpointRollbackServiceV2;
    yield* Effect.flip(service.execute({ ...request, willRetry: true }));
    assert.deepEqual(calls.splice(0), ["files", "noted", "provider", "projection", "cleanup"]);
    // The last attempt leaves the finished rewind as it is, files included.
    yield* service.execute({ ...request, willRetry: false });
    assert.deepEqual(calls.splice(0), ["provider", "projection", "cleanup"]);
  }).pipe(Effect.provide(layerTest));
});

it.effect.skipIf(!symlinksSupported)(
  "rejects an archived thread sharing a worktree through a symlink",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-restore-isolation-" });
      const path = yield* Path.Path;
      const alias = path.join(cwd, "alias");
      yield* fileSystem.symlink(cwd, alias);
      const threadId = ThreadId.make("restore-alias-current");
      const otherId = ThreadId.make("restore-alias-archived");
      const projections = ProjectionStore.ProjectionStoreV2.of({
        getChatFolders: () =>
          Effect.succeed([
            { projectId: ProjectId.make("other-project"), folder: alias, threadIds: [otherId] },
          ]),
        getThreadShell: () =>
          Effect.succeed({
            id: otherId,
            deletedAt: null,
            archivedAt: "2026-01-01T00:00:00.000Z",
            worktreePath: alias,
            lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: otherId },
          } as never),
        getThreadProviderContext: () => Effect.succeed({ providerSessions: [] } as never),
        getCheckpointContext: () =>
          Effect.succeed({ runs: [], checkpointScopes: [], checkpoints: [] }),
      } as never);
      const isolated = yield* isCheckpointRestoreIsolated(
        { id: threadId, worktreePath: cwd },
        { cwd },
        {
          fileSystem,
          path,
          projections,
          projects: ProjectStore.ProjectStoreV2.of({
            get: () => Effect.succeed(unrelatedProject),
          } as never),
        },
      );
      assert.isFalse(isolated);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
