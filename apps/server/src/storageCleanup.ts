import {
  GitCommandError,
  CommandId,
  RunId,
  ThreadId,
  ProviderSessionId,
  StorageMaintenanceError,
  OrchestrationV2AppThreadJson,
  OrchestrationV2ProviderSessionJson,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type {
  OrchestrationV2ThreadShell,
  ProjectId,
  ServerSettings,
  ServerSettingsError,
  TerminalSummary,
  WorktreeCleanupRules,
  StorageCleanupReport,
  StorageCleanupReportEntry,
  StorageCleanupInput,
} from "@t3tools/contracts";
import { resolveWorktreeCleanup } from "@t3tools/shared/projectSettings";
import { makeDrainableWorker } from "@t3tools/shared/DrainableWorker";
import * as Context from "effect/Context";
import * as Crypto from "effect/Crypto";
import * as Deferred from "effect/Deferred";
import * as Layer from "effect/Layer";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import type { PlatformError } from "effect/PlatformError";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Semaphore from "effect/Semaphore";

import * as SideChatService from "./sideChat/SideChatService.ts";
import * as ChatTemp from "./provider/ChatTemp.ts";
import * as ServerConfig from "./config.ts";
import * as GitManager from "./git/GitManager.ts";
import * as ProjectStore from "./orchestration-v2/ProjectStore.ts";
import * as Orchestrator from "./orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "./orchestration-v2/ProjectionStore.ts";
import * as ProviderSessionManager from "./orchestration-v2/ProviderSessionManager.ts";
import { threadHasQueuedTurnStart } from "./orchestration-v2/ThreadSettlementService.ts";
import { forkParked, forkParkedChore } from "./serverActivation.ts";
import { keptWorktreePath } from "./git/keptWorktreePath.ts";
import * as Settings from "./serverSettings.ts";
import * as TerminalManager from "./terminal/Manager.ts";
import * as ExecutionResources from "./execution/ExecutionResources.ts";
import {
  isFilesystemRoot,
  isPrivateWorktree,
  managedWorktreesDirectories,
  realWorktreesDirectory,
  WARM_WORKTREES_DIRECTORY,
} from "./worktreesDirectory.ts";
import { cleanGitLeftovers } from "./retention/gitLeftovers.ts";
import { intervalPassed } from "./scheduling/Scheduler.ts";
import { branchNameFromHeadRef } from "./vcs/gitRefs.ts";
import * as GitVcsDriver from "./vcs/GitVcsDriver.ts";
import { isUncPath } from "@t3tools/shared/path";
import { resolveDeepestRealPath } from "./workspace/WorkspaceScope.ts";
import { withWorkspaceLease } from "./workspace/workspaceLease.ts";
import * as WarmWorktreePool from "./project/WarmWorktreePool.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { formatStorageBytes } from "@t3tools/shared/storageUsage";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { databaseStoragePreview, reclaimDatabaseSpace } from "./storageDatabase.ts";

const decodeCleanupThread = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2AppThreadJson),
);
const decodeCleanupSession = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2ProviderSessionJson),
);

const DAY_MS = 86_400_000;
// After a settle, the project's settle script needs time to open its
// terminal, which then protects the worktree.
const SETTLE_SCRIPT_GRACE_MS = 60_000;
// Worktree creation can precede its thread row, including review-guide checkouts.
const ORPHAN_WORKTREE_GRACE_MS = 60 * 60 * 1_000;
// What Git keeps in its directory while an operation is paused. Status can be clean meanwhile,
// with local edits only in the operation's autostash.
const PAUSED_OPERATION_STATES = [
  "rebase-merge",
  "rebase-apply",
  "MERGE_HEAD",
  "MERGE_AUTOSTASH",
  "CHERRY_PICK_HEAD",
  "REVERT_HEAD",
  // Holds the rest of a multi-commit pick or revert after `git commit` ends a conflict.
  "sequencer",
  "BISECT_LOG",
];

const sentence = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
const REPORT_ENTRY_LIMIT = 200;
const isGitCommandError = Schema.is(GitCommandError);
const isStorageMaintenanceError = Schema.is(StorageMaintenanceError);

/** Git's own words stay; the names of file system and database calls do not. */
export function cleanupFailureReason(error: { readonly _tag?: string; readonly message: string }) {
  if (isGitCommandError(error))
    return `${error.command}: ${error.detail.split(/\r?\n/)[0]}${error.reason ? ` (${error.reason})` : ""}`;
  switch (error._tag) {
    case "PlatformError":
      return "SSHCode could not read or remove a file here. Check who may change this folder.";
    case "SqlError":
      return "The chat history could not be read. Try again.";
    case "OrchestratorProjectionError":
      return "The chat could not be read. Try again.";
    default:
      return error.message.split(/\r?\n/)[0] ?? error.message;
  }
}

const worktreeCleanupEnabled = (rules: WorktreeCleanupRules) =>
  rules.worktreeAfterDays !== null ||
  rules.worktreeSettledAfterDays !== null ||
  rules.worktreeOnMerge ||
  rules.worktreeOnDelete ||
  rules.worktreeUnchanged;

function anyWorktreePolicy(
  settings: ServerSettings,
  predicate: (rules: WorktreeCleanupRules) => boolean,
): boolean {
  return (
    predicate(resolveWorktreeCleanup(settings, null)) ||
    Object.keys(settings.projectSettingsOverrides).some((projectId) =>
      predicate(resolveWorktreeCleanup(settings, projectId as ProjectId)),
    )
  );
}

function sameProjectWorktreePolicies(left: ServerSettings, right: ServerSettings): boolean {
  return [
    ...new Set([
      ...Object.keys(left.projectSettingsOverrides),
      ...Object.keys(right.projectSettingsOverrides),
    ]),
  ].every((projectId) =>
    Equal.equals(
      left.projectSettingsOverrides[projectId as ProjectId]?.worktreeCleanup,
      right.projectSettingsOverrides[projectId as ProjectId]?.worktreeCleanup,
    ),
  );
}

/** Live sessions keep their cwd even when no turn is currently running. */
export function storageCleanupThreadIdle(thread: OrchestrationV2ThreadShell, now: number): boolean {
  return (
    thread.worktreePath !== null &&
    thread.activeRunId === null &&
    thread.providerRetryAt === undefined &&
    (thread.status === "idle" ||
      thread.status === "completed" ||
      thread.status === "interrupted" ||
      thread.status === "failed" ||
      thread.status === "cancelled" ||
      thread.status === "rolled_back") &&
    (thread.pendingBackgroundTasks?.length ?? 0) === 0 &&
    thread.pendingRuntimeRequest === null &&
    !threadHasQueuedTurnStart(thread, now)
  );
}

/** PR metadata refreshes must not reset the inactivity clock. */
export function storageCleanupActivityAt(thread: OrchestrationV2ThreadShell): number {
  return Math.max(
    ...[
      thread.createdAt,
      thread.latestUserMessageAt,
      thread.latestRunRequestedAt,
      thread.latestRunStartedAt,
      thread.latestRunCompletedAt,
    ].flatMap((value) => (value == null ? [] : [DateTime.toEpochMillis(value)])),
  );
}

/** Only a complete subagent chain within this worktree shares ownership. */
function worktreeOwner(threads: ReadonlyArray<OrchestrationV2ThreadShell>) {
  if (threads.length === 1) return threads[0];
  const byId = new Map(threads.map((thread) => [thread.id, thread]));
  const tops = threads.filter(
    (thread) =>
      thread.lineage.parentEnvironmentId !== undefined || !byId.has(thread.lineage.parentThreadId!),
  );
  if (tops.length !== 1) return undefined;
  const owner = tops[0]!;
  for (const thread of threads) {
    let current = thread;
    const seen = new Set<string>();
    while (current.id !== owner.id) {
      if (
        seen.has(current.id) ||
        current.lineage.relationshipToParent !== "subagent" ||
        current.lineage.parentEnvironmentId !== undefined ||
        current.lineage.rootThreadId !== owner.lineage.rootThreadId
      )
        return undefined;
      seen.add(current.id);
      const parent = byId.get(current.lineage.parentThreadId!);
      if (parent === undefined) return undefined;
      current = parent;
    }
  }
  return owner;
}

/**
 * Whether the host's pull request proves this worktree's head was merged. A
 * squash or rebase merge leaves the head outside the default branch, so the
 * merged pull request then has to name this exact commit.
 */
export function storageCleanupPullRequestMerged(
  pullRequest: Pick<
    GitManager.GitBranchPullRequest,
    "state" | "headRef" | "baseRef" | "headSha"
  > | null,
  worktree: {
    readonly branch: string;
    readonly defaultBranch: string;
    readonly headSha: string;
    readonly integrated: boolean;
  },
): boolean {
  return (
    pullRequest?.state === "merged" &&
    (worktree.integrated ||
      (pullRequest.headRef === worktree.branch &&
        pullRequest.baseRef === worktree.defaultBranch &&
        pullRequest.headSha === worktree.headSha))
  );
}

export class StorageCleanup extends Context.Service<
  StorageCleanup,
  {
    readonly runNow: Effect.Effect<StorageCleanupReport, ServerSettingsError>;
    readonly maintain: (
      input: StorageCleanupInput,
    ) => Effect.Effect<StorageCleanupReport, StorageMaintenanceError>;
    readonly latestReport: Effect.Effect<StorageCleanupReport | null>;
    readonly reports: Stream.Stream<StorageCleanupReport | null>;
    readonly drain: Effect.Effect<void>;
  }
>()("t3/storageCleanup") {}

/** Stored queues and ready session rows survive restarts; only runtimes pin scratch files. */
export const readChatTempStates = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const ownership = yield* ExecutionResources.ExecutionResources;
  const rows = yield* sql<{ threadId: string; removed: number }>`
    SELECT thread_id AS threadId, (archived_at IS NOT NULL OR deleted_at IS NOT NULL) AS removed
    FROM orchestration_v2_projection_threads
  `.pipe(NodeSqliteClient.backgroundRead);
  const links = yield* sql<{ threadId: string; sessionId: string }>`
    SELECT thread_id AS threadId, provider_session_id AS sessionId
    FROM orchestration_v2_projection_provider_sessions WHERE thread_id IS NOT NULL
    UNION
    SELECT thread_id AS threadId, provider_session_id AS sessionId
    FROM orchestration_v2_projection_provider_threads WHERE provider_session_id IS NOT NULL AND thread_id IS NOT NULL
  `.pipe(NodeSqliteClient.backgroundRead);
  const live = new Set<string>();
  const checked = new Map<string, boolean>();
  for (const link of links) {
    // A shared session stays up while any chat on the instance runs, so it says nothing about
    // this chat. Those adapters lease each chat's folder while it is loaded instead.
    if (IdAllocator.isSharedProviderSession(link.sessionId)) continue;
    let active = checked.get(link.sessionId);
    if (active === undefined) {
      active = yield* sessions.isLive(ProviderSessionId.make(link.sessionId));
      checked.set(link.sessionId, active);
    }
    if (active) live.add(link.threadId);
  }
  for (const resource of yield* ownership.query({ pinsOnly: true }))
    live.add(resource.owner.threadId);
  return rows.map((row) => ({
    threadId: row.threadId,
    active: live.has(row.threadId),
    removed: Boolean(row.removed),
  }));
});

export const readStaleQueuedRuns = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const now = yield* Clock.currentTimeMillis;
  const states = yield* readChatTempStates;
  const live = new Set(states.filter((state) => state.active).map((state) => state.threadId));
  const rows = yield* sql<{ threadId: string; runId: string }>`
      SELECT r.thread_id AS threadId, r.run_id AS runId
      FROM orchestration_v2_projection_runs r
      JOIN orchestration_v2_projection_threads t ON t.thread_id = r.thread_id
      JOIN orchestration_v2_projection_messages m
        ON m.message_id = json_extract(r.payload_json, '$.userMessageId') AND m.thread_id = r.thread_id
      WHERE r.status = 'queued' AND r.requested_at < ${DateTime.formatIso(DateTime.makeUnsafe(now - 3 * DAY_MS))}
        AND t.deleted_at IS NULL AND COALESCE(json_type(m.payload_json, '$.delegatedCompletion'), 'null') = 'null'
      ORDER BY r.requested_at, r.thread_id, r.ordinal
    `.pipe(NodeSqliteClient.backgroundRead);
  return rows.filter((row) => !live.has(row.threadId));
});

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const chatTemp = yield* Effect.serviceOption(ChatTemp.ChatTemp);
  const sideChats = yield* SideChatService.SideChatService;
  const warmWorktrees = yield* Effect.serviceOption(WarmWorktreePool.WarmWorktreePool);
  const settingsService = yield* Settings.ServerSettingsService;
  const projectStore = yield* ProjectStore.ProjectStoreV2;
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const providerSessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const sql = yield* SqlClient.SqlClient;
  const homeDirectory = yield* HostProcess.HomeDirectory;
  const readTempStates = readChatTempStates.pipe(
    Effect.provideService(SqlClient.SqlClient, sql),
    Effect.provideService(ProviderSessionManager.ProviderSessionManagerV2, providerSessions),
    Effect.provideService(
      ExecutionResources.ExecutionResources,
      yield* ExecutionResources.ExecutionResources,
    ),
  );
  const previewDatabase = databaseStoragePreview.pipe(
    Effect.provideService(SqlClient.SqlClient, sql),
  );
  const reclaimDatabase = reclaimDatabaseSpace.pipe(
    Effect.provideService(SqlClient.SqlClient, sql),
  );
  const git = yield* GitVcsDriver.GitVcsDriver;
  const gitManager = yield* GitManager.GitManager;
  const terminals = yield* TerminalManager.TerminalManager;
  const ownership = yield* ExecutionResources.ExecutionResources;
  const ownsCwd = (directory: string) =>
    ownership
      .query({ directory, pinsOnly: true })
      .pipe(Effect.map((resources) => resources.length > 0));
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const cleanGit = cleanGitLeftovers.pipe(
    Effect.provideService(SqlClient.SqlClient, sql),
    Effect.provideService(GitVcsDriver.GitVcsDriver, git),
    Effect.provideService(FileSystem.FileSystem, fs),
    Effect.provideService(Path.Path, path),
    Effect.provideService(Crypto.Crypto, yield* Crypto.Crypto),
  );
  // Once a day, and at every sweep while a pass left something for the next one.
  let lastGitCleanup: number | null = null;
  // Turn startup leases a checkout's stored path; Git mutations lease its canonical path,
  // which differs under a linked worktrees folder. Removal holds both, stored path first.
  const withRemovalLease = <A, E, R>(worktreePath: string, effect: Effect.Effect<A, E, R>) =>
    withWorkspaceLease(
      worktreePath,
      fs.realPath(worktreePath).pipe(
        Effect.orElseSucceed(() => worktreePath),
        Effect.flatMap((canonical) =>
          canonical === worktreePath ? effect : withWorkspaceLease(canonical, effect),
        ),
      ),
    );
  const defaultWorktreesDir = realWorktreesDirectory(path, config.worktreesDir);
  const privateWorktree = (worktreePath: string) =>
    defaultWorktreesDir.pipe(
      Effect.flatMap((worktreesRoot) => isPrivateWorktree(worktreePath, path, fs, worktreesRoot)),
    );
  const liveTerminals = new Map<string, Map<string, TerminalSummary>>();
  const orphanSizes = new Map<string, number | null>();
  const noteTerminal = (terminal: TerminalSummary) => {
    const threadTerminals =
      liveTerminals.get(terminal.threadId) ?? new Map<string, TerminalSummary>();
    threadTerminals.set(terminal.terminalId, terminal);
    liveTerminals.set(terminal.threadId, threadTerminals);
  };

  const isWindows = yield* HostProcess.isWindows;
  const pathKey = (target: string) => {
    const resolved = path.resolve(target);
    return isWindows ? resolved.toLowerCase() : resolved;
  };
  const inside = (root: string, target: string) => {
    const relative = path.relative(pathKey(root), pathKey(target));
    return (
      relative !== "" &&
      relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative)
    );
  };
  // A missing package may still live under a symlinked checkout. Keep network
  // paths lexical so checking a binding never authenticates to a Windows share.
  const localFolder = (folder: string) =>
    isUncPath(folder)
      ? Effect.succeed(folder)
      : resolveDeepestRealPath(folder, path).pipe(Effect.map((real) => real ?? folder));
  const hasTerminal = (worktreePath: string) =>
    [...liveTerminals.values()]
      .flatMap((entries) => [...entries.values()])
      .some((terminal) => {
        if (terminal.status !== "starting" && terminal.status !== "running") return false;
        const cwd = path.resolve(terminal.cwd);
        return (
          (terminal.worktreePath !== null &&
            path.resolve(terminal.worktreePath) === worktreePath) ||
          cwd === worktreePath ||
          inside(worktreePath, cwd)
        );
      });

  const measureWorktree = (worktreePath: string) =>
    Effect.gen(function* () {
      const root = yield* fs.realPath(worktreePath);
      const pending = [root];
      let entries = 1;
      let bytes = 0;
      while (pending.length > 0) {
        const target = pending.pop()!;
        // Effect's stat follows links. Probe with readLink first to get lstat
        // semantics, including skipping dangling links and directory links.
        const isLink = yield* fs.readLink(target).pipe(
          Effect.as(true),
          Effect.catchIf(
            (error) =>
              error.cause instanceof Error &&
              "code" in error.cause &&
              error.cause.code === "EINVAL",
            () => Effect.succeed(false),
          ),
        );
        if (isLink) continue;
        if ((yield* fs.realPath(target)) !== target) return null;
        const stat = yield* fs.stat(target);
        if (stat.type === "File") bytes += Number(stat.size);
        else if (stat.type === "Directory") {
          const names = yield* fs.readDirectory(target);
          entries += names.length;
          if (entries > 2_000_000) return null;
          for (const name of names) {
            const child = path.join(target, name);
            if (!inside(root, child)) return null;
            pending.push(child);
          }
        }
      }
      return bytes;
    }).pipe(
      Effect.timeout("30 seconds"),
      Effect.orElseSucceed(() => null),
    );

  // Active threads only: archived threads are not candidates and do not count
  // as sharing a worktree. The recheck's getThreadWorktreePaths reads the same set.
  // The snapshot takes seconds on large databases, so it runs on the reader
  // worker instead of the event loop.
  const readThreads = Effect.fn("StorageCleanup.readThreads")(function* () {
    const { threads } = yield* projections
      .getShellSnapshot({ location: "active" })
      .pipe(NodeSqliteClient.backgroundRead);
    const projects = yield* projectStore.listShells();
    return { projects, threads };
  });

  // Local threads under another project need not have a worktreePath of their own.
  const containsProjectRoot = Effect.fn("StorageCleanup.containsProjectRoot")(function* (
    worktreePath: string,
    projects: ReadonlyArray<{ readonly workspaceRoot: string }>,
    realWorktree = worktreePath,
  ) {
    const contains = (folder: string) =>
      pathKey(worktreePath) === pathKey(folder) ||
      inside(worktreePath, folder) ||
      (realWorktree !== worktreePath &&
        (pathKey(realWorktree) === pathKey(folder) || inside(realWorktree, folder)));
    for (const project of projects) {
      const projectPath = path.resolve(project.workspaceRoot);
      if (contains(projectPath) || contains(yield* localFolder(projectPath))) return true;
    }
    return false;
  });

  const reportOrphanWorktrees = Effect.fn("StorageCleanup.reportOrphanWorktrees")(function* (
    roots: ReadonlyArray<string>,
    projects: ReadonlyArray<{ readonly workspaceRoot: string }>,
    entries: StorageCleanupReportEntry[],
  ) {
    // Include deleted and archived threads, even those without a branch or project.
    const rows = yield* sql<{ worktreePath: string }>`
      SELECT DISTINCT json_extract(payload_json, '$.worktreePath') AS "worktreePath"
      FROM orchestration_v2_projection_threads
      WHERE json_extract(payload_json, '$.worktreePath') IS NOT NULL
    `.pipe(NodeSqliteClient.backgroundRead);
    const referenced = new Set<string>();
    for (const row of rows) {
      const resolved = path.resolve(row.worktreePath);
      referenced.add(pathKey(resolved));
      referenced.add(
        pathKey(yield* fs.realPath(resolved).pipe(Effect.orElseSucceed(() => resolved))),
      );
    }
    const referencedAncestors = new Set<string>();
    for (let ancestor of referenced) {
      while (roots.some((root) => inside(root, ancestor))) {
        ancestor = pathKey(path.dirname(ancestor));
        referencedAncestors.add(ancestor);
      }
    }
    const projectRoots = (yield* Effect.forEach(
      yield* Effect.filter(projects, (project) =>
        fs.exists(path.resolve(project.workspaceRoot)).pipe(Effect.orElseSucceed(() => true)),
      ),
      (project) => {
        const resolved = path.resolve(project.workspaceRoot);
        return fs.realPath(resolved).pipe(
          Effect.orElseSucceed(() => resolved),
          Effect.map((realPath) => [resolved, realPath]),
        );
      },
    )).flat();
    const inProject = (target: string, managedRoot: string) =>
      projectRoots.some(
        (root) =>
          !inside(root, managedRoot) && (pathKey(root) === pathKey(target) || inside(root, target)),
      );
    const directories = Effect.fnUntraced(function* (parent: string, managedRoot: string) {
      if (inProject(parent, managedRoot)) return [];
      const result: string[] = [];
      for (const name of yield* fs.readDirectory(parent).pipe(Effect.orElseSucceed(() => []))) {
        const target = path.join(parent, name);
        if (!inside(parent, target) || inProject(target, managedRoot)) continue;
        if (yield* privateWorktree(target)) continue;
        const directory = yield* Effect.gen(function* () {
          if (pathKey(yield* fs.realPath(target)) !== pathKey(target)) return false;
          return (yield* fs.stat(target)).type === "Directory";
        }).pipe(Effect.orElseSucceed(() => false));
        if (directory) result.push(target);
      }
      return result;
    });
    // Let the first walk reach its own limit so unmeasurable folders get cached.
    // Later walks share the remaining sweep budget.
    // Unmeasured folders still appear with an unknown size.
    const now = yield* Clock.currentTimeMillis;
    const measurementDeadline = now + 30_000;
    let firstMeasurement = true;
    const reported = new Set<string>();
    const report = Effect.fnUntraced(
      function* (worktreePath: string) {
        const key = pathKey(worktreePath);
        if (
          reported.has(key) ||
          referenced.has(key) ||
          referencedAncestors.has(key) ||
          projectRoots.some((root) => pathKey(root) === key || inside(worktreePath, root))
        )
          return;
        const modified = Option.getOrNull((yield* fs.stat(worktreePath)).mtime);
        if (modified !== null && modified.getTime() > now - ORPHAN_WORKTREE_GRACE_MS) return;
        const gitPath = path.join(worktreePath, ".git");
        const linked = (yield* fs.exists(gitPath)) && (yield* fs.stat(gitPath)).type === "File";
        reported.add(key);
        const remaining = measurementDeadline - (yield* Clock.currentTimeMillis);
        if (!orphanSizes.has(key) && (firstMeasurement || remaining > 0)) {
          const measured = yield* measureWorktree(worktreePath).pipe(
            firstMeasurement ? Effect.map(Option.some) : Effect.timeoutOption(remaining),
          );
          firstMeasurement = false;
          if (Option.isSome(measured)) orphanSizes.set(key, measured.value);
        }
        const bytes = orphanSizes.get(key) ?? null;
        entries.push({
          kind: "worktree",
          outcome: "kept",
          reason: linked
            ? "No chat uses this worktree"
            : "No chat uses this folder, and it is not a Git worktree",
          path: worktreePath,
          threadId: null,
          threadTitle: null,
          bytes,
          files: null,
        });
      },
      Effect.orElseSucceed(() => undefined),
    );
    for (const root of roots) {
      // Worktrees can be <root>/<repository>/<branch> or explicitly <root>/<name>.
      for (const projectDirectory of yield* directories(root, root)) {
        yield* Effect.gen(function* () {
          if (referenced.has(pathKey(projectDirectory))) return;
          const gitPath = path.join(projectDirectory, ".git");
          if (yield* fs.exists(gitPath)) {
            if ((yield* fs.stat(gitPath)).type === "File") yield* report(projectDirectory);
            return;
          }
          // The pool folder holds its records and owner lock; only a leftover checkout there is an orphan.
          const poolFolder = projectDirectory === path.join(root, WARM_WORKTREES_DIRECTORY);
          for (const worktreePath of yield* directories(projectDirectory, root)) {
            if (poolFolder) {
              const link = path.join(worktreePath, ".git");
              if (!(yield* fs.exists(link)) || (yield* fs.stat(link)).type !== "File") continue;
            }
            yield* report(worktreePath);
          }
        }).pipe(Effect.orElseSucceed(() => undefined));
      }
    }
    for (const key of orphanSizes.keys()) {
      if (!reported.has(key)) orphanSizes.delete(key);
    }
  });

  // Reftable repositories store a single stopped pick or revert as a ref, with no file.
  const pausedOperationRef = Effect.fn("StorageCleanup.pausedOperationRef")(function* (
    cwd: string,
  ) {
    for (const ref of ["CHERRY_PICK_HEAD", "REVERT_HEAD"]) {
      const result = yield* git.execute({
        operation: "StorageCleanup.pausedOperationRef",
        cwd,
        args: ["show-ref", "--exists", ref],
        allowNonZeroExit: true,
      });
      // Exit code 2 means the ref is missing. Keep the worktree on any other failure.
      if (result.exitCode !== 2) return true;
    }
    return false;
  });

  // Whether a checkout is busy or no longer on the expected branch. Two small Git reads,
  // since every worktree in a sweep is asked; statusDetailsLocal also diffs and
  // counts.
  const checkoutBlocked = Effect.fn("StorageCleanup.checkoutBlocked")(function* (
    cwd: string,
    // Nested worktrees and Review storage have no expected branch from a chat.
    branch?: string | null,
  ) {
    const failure = (detail: string) =>
      new GitCommandError({
        operation: "StorageCleanup.checkoutBlocked",
        command: "git",
        cwd,
        detail,
      });
    // Null when cwd is not a repository, or is gone. Git's own messages are
    // matched, so they must not be translated.
    const read = Effect.fnUntraced(function* (args: string[], allowedExitCode?: number) {
      const result = yield* git
        .execute({
          operation: "StorageCleanup.checkoutBlocked",
          cwd,
          args,
          env: { LC_ALL: "C" },
          allowNonZeroExit: true,
        })
        .pipe(
          Effect.catch((error) =>
            Effect.flatMap(fs.exists(cwd), (exists) =>
              exists ? Effect.fail(error) : Effect.succeed(null),
            ),
          ),
        );
      if (result === null) return null;
      if (result.exitCode === 0 || result.exitCode === allowedExitCode) return result;
      // Newer Git reports a broken worktree link as an invalid gitfile, not "not a git repository".
      const stderr = result.stderr.toLowerCase();
      if (
        stderr.includes("not a git repository") ||
        stderr.includes("gitfile does not point to a valid repository")
      )
        return null;
      return yield* failure(
        result.stderr.trim().split(/\r?\n/)[0]?.slice(0, 1000) || "command failed",
      );
    });
    // Git refuses to remove a locked worktree or one with submodules, but does
    // not check either condition when removing the checkout that contains it.
    const markers =
      branch === undefined
        ? [...PAUSED_OPERATION_STATES, "locked", "modules"]
        : PAUSED_OPERATION_STATES;
    const paths = yield* read([
      "rev-parse",
      "--git-path",
      "index",
      "--git-path",
      "reftable",
      ...markers.flatMap((name) => ["--git-path", name]),
    ]);
    if (paths === null) return true;
    const [index, reftable, ...states] = paths.stdout.trimEnd().split(/\r?\n/);
    if (!index || !reftable || states.length !== markers.length) return true;
    // Another Git process is writing to this checkout.
    if (yield* fs.exists(`${path.resolve(cwd, index)}.lock`))
      return yield* failure(
        "Git index is locked. Status will resume when the index lock is removed.",
      );
    for (const state of states) {
      if (yield* fs.exists(path.resolve(cwd, state))) return true;
    }
    if ((yield* fs.exists(path.resolve(cwd, reftable))) && (yield* pausedOperationRef(cwd)))
      return true;
    if (branch === undefined) return false;
    // Exits 1 for a detached HEAD. Reads the full ref name, which is never
    // shortened to "heads/<branch>" when a tag shares the branch name.
    const head = yield* read(["symbolic-ref", "--quiet", "HEAD"], 1);
    if (head === null) return true;
    const ref = head.exitCode === 0 ? head.stdout.trim() : "";
    const name = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length).trim() : null;
    // Status output writes a detached HEAD as "(detached)", so a branch named
    // with a leading "(" has always been read as one.
    return (name?.startsWith("(") ? null : name) !== branch;
  });

  const keptPath = (cwd: string, settings: ServerSettings) =>
    keptWorktreePath(cwd, settings.storageCleanup.keptPaths).pipe(
      Effect.provideService(Path.Path, path),
    );

  const localChangesReason = Effect.fn("StorageCleanup.localChangesReason")(function* (
    cwd: string,
    rules: WorktreeCleanupRules,
  ) {
    const status = yield* git.execute({
      operation: "StorageCleanup.localChanges",
      cwd,
      args: [
        "status",
        "--porcelain=v1",
        "-z",
        "--ignore-submodules=none",
        rules.worktreeKeepWhen === "tracked-changes"
          ? "--untracked-files=no"
          : "--untracked-files=all",
      ],
      maxOutputBytes: 64 * 1024,
    });
    if (status.stdoutTruncated) return "it has too many local changes to check";
    const records = status.stdout.split("\0").filter(Boolean);
    let count = 0;
    for (let i = 0; i < records.length; i++) {
      count++;
      if (/^[RC]|^.[RC]/.test(records[i]!)) i++;
    }
    if (count > 0) return `has uncommitted changes (${count} ${count === 1 ? "file" : "files"})`;
    if (rules.worktreeKeepWhen !== "any-local-files") return null;
    const ignored = yield* git.execute({
      operation: "StorageCleanup.ignoredFiles",
      cwd,
      args: ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"],
      maxOutputBytes: 64 * 1024,
    });
    if (ignored.stdoutTruncated) return "it has too many ignored files to check";
    const file = ignored.stdout
      .split("\0")
      .find((entry) => entry !== "" && !/(^|\/)node_modules\/$/.test(entry));
    return file === undefined ? null : `has ignored files (${file})`;
  });

  // Git says nothing of a worktree in an ignored folder, such as the one Claude gives a subagent,
  // and would remove it with this one.
  const worktreeInsideReason = Effect.fn("StorageCleanup.worktreeInsideReason")(function* (
    cwd: string,
    rules: WorktreeCleanupRules,
    serverSettings: ServerSettings,
  ) {
    const root = yield* fs.realPath(cwd);
    for (const folder of yield* git.listWorktreePaths(cwd)) {
      const realFolder = yield* fs.realPath(folder).pipe(Effect.orElseSucceed(() => folder));
      const candidate = inside(root, realFolder)
        ? realFolder
        : inside(root, folder)
          ? folder
          : null;
      if (candidate === null) continue;
      const nested = `a Git worktree inside it (${path.relative(root, candidate)})`;
      if (yield* checkoutBlocked(candidate))
        return `${nested} is locked, has submodules or has a paused Git operation`;
      if (yield* keptPath(candidate, serverSettings)) return `${nested} contains a kept file`;
      const reason =
        (yield* git.countLooseCommits({ cwd: candidate })) > 0
          ? "has commits on no branch"
          : yield* localChangesReason(candidate, rules);
      if (reason !== null) return `${nested} ${reason}`;
    }
    return null;
  });

  const cleanupGit = Effect.fn("StorageCleanup.cleanupGit")(function* (
    cwd: string,
    args: string[],
    command: string,
  ) {
    const result = yield* git.execute({
      operation: "StorageCleanup.cleanupGit",
      cwd,
      args,
      // Its words are matched below, so they must not be translated.
      env: { LC_ALL: "C" },
      allowNonZeroExit: true,
      timeoutMs: 300_000,
    });
    if (result.exitCode !== 0) {
      const lines = result.stderr.trim().split(/\r?\n/);
      // Warnings can come before the reason.
      const reason = lines.find((line) => /^(?:fatal|error):/.test(line)) ?? lines[0];
      return yield* Effect.fail(
        new GitCommandError({
          operation: "StorageCleanup.cleanupGit",
          command,
          cwd,
          detail: reason?.slice(0, 1000) || "command failed",
        }),
      );
    }
  });

  const cleanWorktrees = Effect.fn("StorageCleanup.cleanWorktrees")(function* (
    serverSettings: ServerSettings,
    now: number,
    entries: StorageCleanupReportEntry[],
  ) {
    if (!anyWorktreePolicy(serverSettings, worktreeCleanupEnabled)) return;
    const roots: Array<string> = [];
    for (const directory of managedWorktreesDirectories(
      serverSettings,
      config.worktreesDir,
      path,
      homeDirectory,
    )) {
      // An unmounted drive only skips its own worktrees.
      const root = yield* fs.exists(directory).pipe(
        Effect.flatMap((exists) => (exists ? fs.realPath(directory) : Effect.succeed(null))),
        Effect.orElseSucceed(() => null),
      );
      if (root !== null && !isFilesystemRoot(root, path)) roots.push(root);
    }
    const deletedRows = yield* sql<{ payload_json: string; workspaceRoot: string }>`
          SELECT t.payload_json, p.workspace_root AS "workspaceRoot"
          FROM orchestration_v2_projection_threads t
          JOIN projection_projects p ON p.project_id = t.project_id
          WHERE t.deleted_at IS NOT NULL
        `;
    const deletedThreads = (yield* Effect.forEach(deletedRows, (row) =>
      decodeCleanupThread(row.payload_json).pipe(
        Effect.map((thread) => [{ ...thread, workspaceRoot: row.workspaceRoot }]),
        // A record that cannot be read names no folder to remove. The other chats still do.
        Effect.orElseSucceed(() => []),
      ),
    ))
      .flat()
      .filter((thread) => thread.worktreePath !== null && thread.branch !== null);
    const snapshot = yield* readThreads();
    const refreshedDefaultRefs = new Map<string, Set<string>>();
    const groups = Map.groupBy(
      snapshot.threads.filter((thread) => thread.worktreePath !== null),
      (thread) => path.resolve(thread.worktreePath!),
    );
    // Resolve ordinary paths once per sweep. Recheck aliases after measurement,
    // since a link can change targets without a new binding in the database.
    const canonicalBindings = new Set<string>();
    // A deleted chat's subagents worked in its folder, so one answer covers them all.
    const answered = new Set<string>();
    const candidates = [
      ...[...groups.values()].map((group) => worktreeOwner(group) ?? group[0]!),
      ...deletedThreads.filter((thread) => {
        const folder = path.resolve(thread.worktreePath!);
        const key = [folder, thread.branch, thread.projectId].join("\0");
        if (groups.has(folder) || answered.has(key)) return false;
        answered.add(key);
        return true;
      }),
    ];
    for (const thread of candidates) {
      const settings = resolveWorktreeCleanup(serverSettings, thread.projectId);
      if (!worktreeCleanupEnabled(settings)) continue;
      const worktreePath = path.resolve(thread.worktreePath!);
      const group = groups.get(worktreePath) ?? [];
      const activityAt = Math.max(...group.map(storageCleanupActivityAt));
      const deleted = "workspaceRoot" in thread;
      const project = deleted
        ? { workspaceRoot: thread.workspaceRoot }
        : snapshot.projects.find((entry) => entry.id === thread.projectId);
      const entry: StorageCleanupReportEntry = {
        kind: "worktree",
        outcome: "kept",
        reason: "",
        path: worktreePath,
        threadId: thread.id,
        threadTitle: thread.title,
        bytes: null,
        files: null,
      };
      const keep = (reason: string) => entries.push({ ...entry, reason: sentence(reason) });
      yield* Effect.gen(function* () {
        if (!(yield* fs.exists(worktreePath))) return;
        if (yield* privateWorktree(worktreePath)) return;
        if (deleted && !settings.worktreeOnDelete) return keep("no rules apply");
        if (group.length > 1 && worktreeOwner(group) === undefined)
          return keep(`shared by ${group.length} chats`);
        if (project === undefined) return keep("its project is gone");
        if (
          thread.branch === null ||
          (!deleted && !group.every((member) => storageCleanupThreadIdle(member, now)))
        )
          return keep("its chat is still working or has work waiting");
        if (group.some((member) => member.branch !== thread.branch))
          return keep("a subagent's chat is on another branch");
        if (hasTerminal(worktreePath)) return keep("a terminal is open in it");
        // Roots are canonical, so compare canonical paths. A symlinked parent
        // (a linked drive) is fine; a symlinked worktree directory is not.
        const realPath = yield* fs.realPath(worktreePath);
        const realParent = yield* fs.realPath(path.dirname(worktreePath));
        if (realPath !== path.join(realParent, path.basename(worktreePath)))
          return keep("this folder is only a link to another folder");
        if (!roots.some((root) => inside(root, realPath)))
          return keep("it is not in the folder where SSHCode keeps worktrees");
        if (yield* containsProjectRoot(worktreePath, [project, ...snapshot.projects], realPath))
          return keep("a project is inside it");
        // A linked worktree has a .git file. Never remove a main checkout.
        const gitLink = yield* fs
          .stat(path.join(worktreePath, ".git"))
          .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined));
        if (gitLink?.type !== "File") return keep("it is not a Git worktree");
        // Moving a project breaks its worktrees' Git link, which would read as a changed branch.
        if (!(yield* fs.exists(path.resolve(project.workspaceRoot))))
          return keep("project folder is missing");
        if (yield* checkoutBlocked(worktreePath, thread.branch))
          return keep("its branch changed, or a Git operation is paused in it");
        if (yield* keptPath(worktreePath, serverSettings)) return keep("contains a kept file");
        const changes = yield* localChangesReason(worktreePath, settings);
        if (changes !== null) return keep(changes);
        // The project's settle script starts in the worktree right after a
        // settle. Settling stamps updatedAt now, even when automatic
        // settlement backdates settledAt to the thread's last activity.
        if (
          !deleted &&
          group.some(
            (member) =>
              member.settledAt !== null &&
              now - Math.max(DateTime.toEpochMillis(member.updatedAt), activityAt) <
                SETTLE_SCRIPT_GRACE_MS,
          )
        )
          return keep("settled moments ago");
        const head = yield* git.resolveCommit({ cwd: worktreePath, revision: "HEAD" });
        const old =
          !deleted &&
          settings.worktreeAfterDays !== null &&
          activityAt < now - settings.worktreeAfterDays * DAY_MS;
        const settledFor =
          deleted || thread.settledAt === null
            ? null
            : now - Math.max(DateTime.toEpochMillis(thread.settledAt), activityAt);
        const settledDays = settledFor === null ? null : Math.floor(settledFor / DAY_MS);
        const settled =
          settledFor !== null &&
          settings.worktreeSettledAfterDays !== null &&
          settledFor >= settings.worktreeSettledAfterDays * DAY_MS;
        let eligible = deleted || old || settled;
        let removalReason = deleted
          ? "its chat was deleted"
          : old
            ? `inactive for ${Math.floor((now - activityAt) / DAY_MS)} days`
            : `settled for ${settledDays} days`;
        if (!eligible && (settings.worktreeUnchanged || settings.worktreeOnMerge)) {
          const repositoryCwd = path.resolve(project.workspaceRoot);
          const remote = yield* git.resolvePrimaryRemoteName(repositoryCwd);
          const branch = yield* git.resolveDefaultBranchName(repositoryCwd, remote);
          if (branch === null) return keep("the default branch was not found");
          const defaultRef = `refs/remotes/${remote}/${branch}`;
          const refreshed = refreshedDefaultRefs.get(repositoryCwd) ?? new Set<string>();
          if (!refreshed.has(defaultRef)) {
            yield* git.fetchRemoteTrackingBranch({
              cwd: repositoryCwd,
              remoteName: remote,
              remoteBranch: branch,
            });
            refreshed.add(defaultRef);
            refreshedDefaultRefs.set(repositoryCwd, refreshed);
          }
          const base = yield* git.resolveCommit({
            cwd: worktreePath,
            revision: defaultRef,
          });
          const ancestor = yield* git.execute({
            operation: "StorageCleanup.integratedBranch",
            cwd: worktreePath,
            args: ["merge-base", "--is-ancestor", head.commitSha, base.commitSha],
            allowNonZeroExit: true,
          });
          const integrated = ancestor.exitCode === 0;
          eligible = integrated && settings.worktreeUnchanged;
          if (eligible) removalReason = "no commits beyond the default branch";
          if (!eligible && settings.worktreeOnMerge && thread.branch !== null) {
            const pullRequest = yield* gitManager.branchPullRequest(
              { cwd: worktreePath, branch: thread.branch },
              { refresh: true },
            );
            eligible = storageCleanupPullRequestMerged(pullRequest, {
              branch: thread.branch,
              defaultBranch: branch,
              headSha: head.commitSha,
              integrated,
            });
            if (eligible) removalReason = "pull request was merged";
          }
        }
        if (!eligible)
          return keep(
            !deleted && settings.worktreeAfterDays !== null
              ? `inactive for ${Math.floor((now - activityAt) / DAY_MS)} of ${settings.worktreeAfterDays} days`
              : settings.worktreeSettledAfterDays !== null
                ? settledFor === null
                  ? "not settled"
                  : `settled for ${settledDays} of ${settings.worktreeSettledAfterDays} days`
                : settings.worktreeOnMerge
                  ? "not merged"
                  : "has commits beyond the default branch",
          );
        // Threads, queued deletion work and provider sessions as they are now, so a
        // queued turn, resumed session or new thread sharing this path cancels
        // the removal. Read only this path's threads: a full snapshot per
        // worktree takes seconds on large databases.
        const blockedSinceCheck = Effect.fnUntraced(function* () {
          if (yield* ownsCwd(worktreePath)) return "an agent or a command is still using it";
          const latestProjects = yield* projectStore.listShells();
          if (yield* containsProjectRoot(worktreePath, [project, ...latestProjects], realPath))
            return "a project is inside it";
          const bindings = yield* projections.getThreadWorktreePaths();
          const latest = [];
          for (const entry of bindings) {
            const folder = path.resolve(entry.worktreePath);
            if (folder === worktreePath) {
              latest.push(entry);
              continue;
            }
            const real = canonicalBindings.has(folder) ? folder : yield* localFolder(folder);
            if (real === folder) canonicalBindings.add(folder);
            if (
              inside(worktreePath, folder) ||
              pathKey(real) === pathKey(realPath) ||
              inside(realPath, real)
            )
              return "another chat works inside it";
          }
          if (hasTerminal(worktreePath)) return "a terminal is open in it";
          if (deleted) {
            if (
              latest.length > 0 ||
              !resolveWorktreeCleanup(yield* settingsService.getSettings, thread.projectId)
                .worktreeOnDelete
            )
              return "its chat or the cleanup settings just changed";
            // V2 deletion queues durable cleanup. Do not remove its checkout until
            // every effect has finished successfully or was explicitly cancelled.
            const pendingCleanup = yield* sql`
              SELECT 1 FROM orchestration_v2_effect_outbox
              WHERE thread_id = ${thread.id} AND status NOT IN ('succeeded', 'cancelled') LIMIT 1
            `;
            if (pendingCleanup.length > 0) return "its chat is still being deleted";
          } else {
            const latestShells = yield* Effect.forEach(latest, (entry) =>
              projections.getThreadShell(entry.threadId),
            );
            const latestGroup = latestShells.filter((shell) => shell !== null);
            const latestOwner = worktreeOwner(latestGroup);
            if (
              latestGroup.length !== group.length ||
              latestOwner?.id !== thread.id ||
              latestOwner?.branch !== thread.branch ||
              latestGroup.some((shell) => {
                const previous = group.find((member) => member.id === shell.id);
                return (
                  previous === undefined ||
                  shell.branch !== thread.branch ||
                  !Equal.equals(shell.settledAt, previous.settledAt) ||
                  (shell.settledAt !== null &&
                    !Equal.equals(shell.updatedAt, previous.updatedAt)) ||
                  !storageCleanupThreadIdle(shell, now) ||
                  path.resolve(shell.worktreePath!) !== worktreePath ||
                  storageCleanupActivityAt(shell) !== storageCleanupActivityAt(previous)
                );
              })
            )
              return "its chat was just used or changed";
          }
          // Sessions can outlive their run and can be shared across app threads.
          const sessionRows = yield* sql<{ payload_json: string }>`
            SELECT payload_json FROM orchestration_v2_projection_provider_sessions
            WHERE status != 'stopped'
          `;
          const sessions = yield* Effect.forEach(sessionRows, (row) =>
            decodeCleanupSession(row.payload_json),
          );
          // A stored session can stay ready after its runtime was released,
          // for example once every thread detached; only a live one holds it.
          for (const session of sessions) {
            const cwd = path.resolve(session.cwd);
            if (
              (cwd === worktreePath || inside(worktreePath, cwd)) &&
              (yield* providerSessions.isLive(session.id))
            )
              return "an agent is still open in it";
          }
          return yield* worktreeInsideReason(
            worktreePath,
            settings,
            yield* settingsService.getSettings,
          );
        });
        // Most cancelled removals are caught here, before the worktree is walked.
        const blocked = yield* blockedSinceCheck();
        if (blocked !== null) return keep(blocked);
        // A deleted chat has released its path. Saved chats keep their path
        // so the next turn can recreate the checkout from their branch.
        if (deleted && Option.isSome(warmWorktrees)) {
          if (yield* keptPath(worktreePath, yield* settingsService.getSettings))
            return keep("contains a kept file");
          const changes = yield* localChangesReason(worktreePath, settings);
          if (changes !== null) return keep(changes);
          const outcome = yield* warmWorktrees.value.recycle({
            cwd: project.workspaceRoot,
            path: worktreePath,
            expectedHead: head.commitSha,
          });
          if (outcome === "in-use") return keep("it is in use or just changed");
          if (outcome === "recycled") {
            entries.push({ ...entry, outcome: "removed", reason: sentence(removalReason) });
            yield* gitManager.invalidateStatus(project.workspaceRoot);
            return;
          }
        }
        const bytes = yield* measureWorktree(worktreePath);
        // The walk can take a while; ask again for anything that started during it.
        const blockedWhileMeasuring = yield* blockedSinceCheck();
        if (blockedWhileMeasuring !== null) return keep(blockedWhileMeasuring);
        if (yield* checkoutBlocked(worktreePath, thread.branch))
          return keep("its branch just changed, or a Git operation is paused in it");
        if (
          (yield* git.resolveCommit({ cwd: worktreePath, revision: "HEAD" })).commitSha !==
          head.commitSha
        )
          return keep("it just got a new commit");
        const finalChanges = yield* localChangesReason(worktreePath, settings);
        if (finalChanges !== null) return keep(finalChanges);
        const latest = yield* settingsService.getSettings;
        const current = resolveWorktreeCleanup(latest, thread.projectId);
        if (
          Object.keys(settings).some(
            (key) =>
              current[key as keyof typeof settings] !== settings[key as keyof typeof settings],
          )
        )
          return keep("the cleanup settings just changed");
        // Clean only untracked files; Git must still refuse removal if a tracked
        // edit arrives after our last status check.
        if (yield* ownsCwd(worktreePath)) return keep("an agent or a command is still using it");
        if (yield* keptPath(worktreePath, latest)) return keep("contains a kept file");
        const remove = cleanupGit(
          project.workspaceRoot,
          ["-c", "status.showUntrackedFiles=normal", "worktree", "remove", worktreePath],
          "git worktree remove",
        );
        yield* settings.worktreeKeepWhen === "tracked-changes"
          ? remove.pipe(
              // Git asks about untracked files last. A worktree that stays for another reason,
              // locked or with submodules, keeps its files too.
              Effect.catchIf(
                (error) =>
                  isGitCommandError(error) &&
                  error.detail.includes("contains modified or untracked files"),
                () =>
                  Effect.gen(function* () {
                    if (yield* keptPath(worktreePath, yield* settingsService.getSettings))
                      return yield* new GitCommandError({
                        operation: "StorageCleanup.cleanupGit",
                        command: "git clean",
                        cwd: worktreePath,
                        detail: "This worktree now contains a kept file.",
                      });
                    yield* cleanupGit(worktreePath, ["clean", "-ffdx"], "git clean");
                    yield* remove;
                  }),
              ),
            )
          : remove;
        entries.push({ ...entry, outcome: "removed", reason: sentence(removalReason), bytes });
        yield* gitManager.invalidateStatus(project.workspaceRoot);
        // Preserve branch and path: ProviderTurnStartService recreates the checkout
        // from that branch when the thread is resumed.
        yield* Effect.logInfo("storage cleanup removed worktree", { threadId: thread.id });
      }).pipe(
        (effect) => withRemovalLease(worktreePath, effect),
        Effect.catch((error) =>
          Effect.gen(function* () {
            entries.push({
              ...entry,
              outcome: "failed",
              reason: cleanupFailureReason(error),
            });
            yield* Effect.logWarning("storage cleanup failed for worktree", {
              threadId: thread.id,
              error,
            });
          }),
        ),
      );
    }
    yield* reportOrphanWorktrees(
      roots,
      yield* projectStore.list({ includeDeleted: true }),
      entries,
    );
  });

  const cleanFiles = Effect.fn("StorageCleanup.cleanFiles")(function* (
    root: string,
    days: number | null,
    now: number,
    rotatedLogs: boolean,
    // Owned by the caller so files removed before a failure still count.
    removed: { files: number; bytes: number },
  ) {
    if (days === null || !(yield* fs.exists(root))) return removed;
    const baseDir = path.resolve(config.baseDir);
    const configuredRoot = path.resolve(root);
    if (!inside(baseDir, configuredRoot)) return removed;
    const realRoot = yield* fs.realPath(root);
    const realBaseDir = yield* fs.realPath(baseDir);
    // Allow aliases in the configured base path while keeping cleanup within its own directories.
    if (realRoot !== path.join(realBaseDir, path.relative(baseDir, configuredRoot))) return removed;
    // The first file that could not be read or removed. The others go all the same.
    let failure: PlatformError | undefined;
    const visit = Effect.fn("StorageCleanup.visitFiles")(function* (
      directory: string,
    ): Effect.fn.Return<void, PlatformError | ServerSettingsError> {
      for (const name of yield* fs.readDirectory(directory)) {
        const rulesChanged = yield* visitEntry(path.join(directory, name), name).pipe(
          Effect.catchTags({
            PlatformError: (error) => {
              // Gone meanwhile, or a link to nothing.
              if (error.reason._tag !== "NotFound") failure ??= error;
              return Effect.succeed(false);
            },
          }),
        );
        if (rulesChanged) return;
      }
    });
    const visitEntry = Effect.fnUntraced(function* (target: string, name: string) {
      if ((yield* fs.realPath(target)) !== target || !inside(realRoot, target)) return false;
      const stat = yield* fs.stat(target);
      if (stat.type === "Directory" && rotatedLogs) {
        yield* visit(target);
      } else if (stat.type === "File" && (!rotatedLogs || /\.(?:log|ndjson)\.\d+$/.test(name))) {
        const modified = Option.getOrNull(stat.mtime);
        if (modified !== null && modified.getTime() < now - days * DAY_MS) {
          const current = (yield* settingsService.getSettings).storageCleanup;
          if ((rotatedLogs ? current.logsAfterDays : current.browserArtifactsAfterDays) !== days)
            return true;
          yield* fs.remove(target);
          removed.files++;
          removed.bytes += Number(stat.size);
        }
      }
      return false;
    });
    yield* visit(realRoot);
    if (failure !== undefined) return yield* Effect.fail(failure);
    return removed;
  });

  const reportRef = yield* SubscriptionRef.make<StorageCleanupReport | null>(null);
  const sweepGate = yield* Semaphore.make(1);
  let previewSequence = 0;
  let preview:
    | {
        id: string;
        expiresAt: number;
        runs: ReadonlyArray<{ threadId: string; runId: string }>;
        worktrees: Map<string, { branch: string | null; head: string; owners: string }>;
      }
    | undefined;
  const staleQueuedRuns = readStaleQueuedRuns.pipe(
    Effect.provideService(SqlClient.SqlClient, sql),
    Effect.provideService(ProviderSessionManager.ProviderSessionManagerV2, providerSessions),
    Effect.provideService(ExecutionResources.ExecutionResources, ownership),
  );
  const managedRoots = Effect.gen(function* () {
    const settings = yield* settingsService.getSettings;
    return yield* Effect.forEach(
      managedWorktreesDirectories(settings, config.worktreesDir, path, homeDirectory),
      (root) => fs.realPath(root).pipe(Effect.orElseSucceed(() => null)),
    ).pipe(
      Effect.map((roots) =>
        roots.filter((root): root is string => root !== null && !isFilesystemRoot(root, path)),
      ),
    );
  });
  const inspectWorktree = Effect.fn("StorageCleanup.inspectWorktree")(function* (target: string) {
    const roots = yield* managedRoots;
    const projects = yield* projectStore.list({ includeDeleted: true });
    const keep = (reason: string) => ({ reason, identity: null });
    const canonical = yield* fs.realPath(target);
    if (yield* privateWorktree(canonical))
      return keep("SSHCode keeps this copy ready for new chats");
    if (canonical !== target)
      return keep("Its path goes through a link. Look at the real folder first.");
    const parent = yield* fs.realPath(path.dirname(target));
    if (canonical !== path.join(parent, path.basename(target)))
      return keep("This folder is only a link to another folder");
    if (!roots.some((root) => inside(root, canonical)))
      return keep("It is not in the folder where SSHCode keeps worktrees");
    if (yield* containsProjectRoot(canonical, projects)) return keep("A project is inside it");
    if ((yield* fs.stat(path.join(canonical, ".git"))).type !== "File")
      return keep("It is not a Git worktree");
    if (hasTerminal(canonical) || (yield* ownsCwd(canonical)))
      return keep("An agent, a command or a terminal is using it");
    const canonicalCwd = (cwd: string) =>
      fs.realPath(cwd).pipe(Effect.orElseSucceed(() => path.resolve(cwd)));
    for (const resource of yield* ownership.query({ pinsOnly: true })) {
      if (resource.workspace.type !== "local" || resource.workspace.cwd === null) continue;
      const cwd = yield* canonicalCwd(resource.workspace.cwd);
      if (cwd === canonical || inside(canonical, cwd))
        return keep("An agent or a command is still using it");
    }
    for (const terminals of liveTerminals.values())
      for (const terminal of terminals.values()) {
        if (terminal.status !== "running" && terminal.status !== "starting") continue;
        for (const raw of [terminal.cwd, terminal.worktreePath]) {
          if (raw === null) continue;
          const cwd = yield* canonicalCwd(raw);
          if (cwd === canonical || inside(canonical, cwd)) return keep("A terminal is open in it");
        }
      }
    const allRows = yield* sql<{
      threadId: string;
      ownerPath: string;
      deleted: number;
      pendingCleanup: number;
    }>`
      SELECT t.thread_id AS threadId, t.deleted_at IS NOT NULL AS deleted,
        json_extract(t.payload_json, '$.worktreePath') AS ownerPath,
        EXISTS (SELECT 1 FROM orchestration_v2_effect_outbox e WHERE e.thread_id = t.thread_id AND e.status NOT IN ('succeeded', 'cancelled')) AS pendingCleanup
      FROM orchestration_v2_projection_threads t
      WHERE json_extract(t.payload_json, '$.worktreePath') IS NOT NULL
    `;
    const rows: (typeof allRows)[number][] = [];
    for (const row of allRows) {
      const ownerPath = path.resolve(row.ownerPath);
      if (ownerPath === canonical) {
        rows.push(row);
        continue;
      }
      const folder = yield* localFolder(ownerPath);
      if (pathKey(folder) === pathKey(canonical)) return keep("A chat uses it through a link");
      if (
        (!row.deleted || row.pendingCleanup) &&
        (inside(canonical, ownerPath) || inside(canonical, folder))
      )
        return keep("Another chat works inside it");
    }
    const now = yield* Clock.currentTimeMillis;
    const owners: OrchestrationV2ThreadShell[] = [];
    for (const row of rows) {
      if (row.deleted) {
        if (row.pendingCleanup) return keep("Its chat is still being deleted");
        continue;
      }
      const shell = yield* projections.getThreadShell(ThreadId.make(row.threadId));
      if (shell === null || !storageCleanupThreadIdle(shell, now))
        return keep("Its chat is still working or has work waiting");
      owners.push(shell);
    }
    if (owners.length > 1 && worktreeOwner(owners) === undefined)
      return keep(`Shared by ${owners.length} separate chats`);
    const sessionRows = yield* sql<{ payload_json: string }>`
      SELECT payload_json FROM orchestration_v2_projection_provider_sessions WHERE status NOT IN ('stopped', 'error')
    `;
    for (const row of sessionRows) {
      const session = yield* decodeCleanupSession(row.payload_json);
      const cwd = yield* canonicalCwd(session.cwd);
      if (
        (cwd === canonical || inside(canonical, cwd)) &&
        (yield* providerSessions.isLive(session.id))
      )
        return keep("An agent is still open in it");
    }
    const settings = yield* settingsService.getSettings;
    if (yield* checkoutBlocked(canonical))
      return keep("It is locked, has submodules or has a paused Git operation");
    if (yield* keptPath(canonical, settings)) return keep("Contains a kept file.");
    const reviewRules = {
      ...resolveWorktreeCleanup(settings, null),
      worktreeKeepWhen: "any-local-files" as const,
    };
    const changes = yield* localChangesReason(canonical, reviewRules);
    if (changes !== null) return keep(sentence(changes));
    const nested = yield* worktreeInsideReason(canonical, reviewRules, settings);
    if (nested !== null) return keep(sentence(nested));
    const unpushed = yield* git.execute({
      operation: "StorageCleanup.unpushed",
      cwd: canonical,
      args: ["rev-list", "--max-count=1", "HEAD", "--not", "--remotes"],
    });
    if (unpushed.stdout.trim()) return keep("Has commits that have not been pushed to a remote");
    const branchResult = yield* git.execute({
      operation: "StorageCleanup.branch",
      cwd: canonical,
      args: ["symbolic-ref", "--quiet", "HEAD"],
      allowNonZeroExit: true,
    });
    if (branchResult.exitCode !== 0 && branchResult.exitCode !== 1)
      return keep("Its branch could not be read");
    const branch = branchNameFromHeadRef(branchResult.stdout);
    const head = (yield* git.resolveCommit({ cwd: canonical, revision: "HEAD" })).commitSha;
    return {
      reason: "Clean and pushed. Removing it keeps the chat and the branch.",
      identity: {
        branch,
        head,
        owners: rows
          .map((row) => `${row.threadId}:${row.deleted}`)
          .sort()
          .join(","),
      },
    };
  });
  const maintenancePreview = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const runs = yield* staleQueuedRuns;
    const roots = yield* managedRoots;
    const entries: StorageCleanupReportEntry[] = [];
    yield* reportOrphanWorktrees(
      roots,
      yield* projectStore.list({ includeDeleted: true }),
      entries,
    );
    const rows = yield* sql<{
      worktreePath: string;
      threadId: string;
      title: string;
      archived: number;
    }>`
      SELECT json_extract(payload_json, '$.worktreePath') AS "worktreePath", thread_id AS threadId,
        json_extract(payload_json, '$.title') AS title, archived_at IS NOT NULL AS archived
      FROM orchestration_v2_projection_threads
      WHERE json_extract(payload_json, '$.worktreePath') IS NOT NULL
    `;
    for (const row of rows) {
      const target = path.resolve(row.worktreePath);
      if (entries.some((entry) => entry.path === target)) continue;
      // A folder that cannot be looked at says nothing about the others.
      if (!(yield* fs.exists(target).pipe(Effect.orElseSucceed(() => false)))) continue;
      entries.push({
        kind: "worktree",
        outcome: "kept",
        path: target,
        threadId: ThreadId.make(row.threadId),
        threadTitle: `${row.archived ? "Archived: " : ""}${row.title}`,
        bytes: null,
        files: null,
        reason: "",
      });
    }
    const displayed = entries.slice(0, REPORT_ENTRY_LIMIT);
    const measurementDeadline = (yield* Clock.currentTimeMillis) + 30_000;
    const worktrees = new Map<string, { branch: string | null; head: string; owners: string }>();
    for (let index = 0; index < displayed.length; index++) {
      const entry = displayed[index]!;
      if (entry.path === null) continue;
      const check = yield* inspectWorktree(entry.path).pipe(
        Effect.catch((error) =>
          Effect.succeed({ reason: cleanupFailureReason(error), identity: null }),
        ),
      );
      const remaining = measurementDeadline - (yield* Clock.currentTimeMillis);
      const measured =
        entry.bytes !== null || remaining <= 0
          ? entry.bytes
          : yield* measureWorktree(entry.path).pipe(
              Effect.timeoutOption(remaining),
              Effect.map(Option.getOrElse(() => null)),
            );
      displayed[index] = {
        ...entry,
        reason: check.reason,
        removable: check.identity !== null,
        bytes: measured,
      };
      if (check.identity !== null) worktrees.set(entry.path, check.identity);
    }
    preview = { id: `${now}:${++previewSequence}`, expiresAt: now + 10 * 60_000, runs, worktrees };
    const database = yield* previewDatabase.pipe(
      Effect.map((value) => value.report),
      Effect.orElseSucceed(() => null),
    );
    return {
      trigger: "manual",
      startedAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
      finishedAt: DateTime.formatIso(yield* DateTime.now),
      entries: displayed,
      counts: { removed: 0, kept: entries.length, failed: 0 },
      omittedCount: entries.length - displayed.length,
      bytesFreed: 0,
      maintenance: { previewId: preview.id, staleQueuedRunCount: runs.length, database },
    } satisfies StorageCleanupReport;
  });
  const maintain: StorageCleanup["Service"]["maintain"] = (input) =>
    sweepGate
      .withPermits(1)(
        Effect.gen(function* () {
          if (input.action === "preview") {
            const report = yield* maintenancePreview;
            yield* SubscriptionRef.set(reportRef, report);
            return report;
          }
          const selected = preview;
          if (
            selected === undefined ||
            selected.id !== input.previewId ||
            selected.expiresAt < (yield* Clock.currentTimeMillis)
          )
            return yield* new StorageMaintenanceError({
              message: "This preview is out of date. Choose Review storage again.",
            });
          let message: string;
          let database: import("@t3tools/contracts").StorageDatabaseReport | undefined;
          if (input.action === "cancel-stale-queued-runs") {
            const current = yield* staleQueuedRuns;
            let cancelled = 0;
            const refused: Array<{ readonly _tag?: string; readonly message: string }> = [];
            for (const run of selected.runs) {
              if (!current.some((row) => row.runId === run.runId && row.threadId === run.threadId))
                continue;
              // The orchestrator rechecks status while serializing the command. Never delete messages.
              yield* engine
                .dispatch({
                  type: "queued-run.cancel",
                  retainMessage: true,
                  commandId: CommandId.make(`storage-cancel:${selected.id}:${run.runId}`),
                  threadId: ThreadId.make(run.threadId),
                  runId: RunId.make(run.runId),
                })
                .pipe(
                  Effect.match({
                    onSuccess: () => cancelled++,
                    onFailure: (error) => refused.push(error),
                  }),
                );
            }
            // One chat that cannot be read must not keep the queues of all the others.
            if (cancelled === 0 && refused.length > 0) return yield* Effect.fail(refused[0]!);
            message = `Cancelled ${cancelled} queued ${cancelled === 1 ? "run" : "runs"}. Their messages stay in the chats.${refused.length > 0 ? ` ${refused.length} could not be cancelled: ${cleanupFailureReason(refused[0]!)}` : ""}`;
          } else if (input.action === "reclaim-space") {
            database = yield* reclaimDatabase;
            message = `Reclaimed ${formatStorageBytes(database.reclaimedBytes ?? 0)}. No chats were changed.${database.checkpointBusy ? " The database was in use, so some space is left. Try again later." : ""}`;
          } else if (input.action === "remove-worktree" && input.path !== undefined) {
            const target = path.resolve(input.path);
            const identity = selected.worktrees.get(target);
            if (!identity)
              return yield* new StorageMaintenanceError({
                message:
                  "This worktree could not be removed when it was checked. Choose Review storage again.",
              });
            yield* withRemovalLease(
              target,
              Effect.gen(function* () {
                const current = yield* inspectWorktree(target);
                if (
                  !current.identity ||
                  current.identity.head !== identity.head ||
                  current.identity.branch !== identity.branch ||
                  current.identity.owners !== identity.owners
                )
                  return yield* new StorageMaintenanceError({
                    message: `This worktree changed since the preview: ${current.reason}`,
                  });
                const common = yield* git.execute({
                  operation: "StorageCleanup.commonDirectory",
                  cwd: target,
                  args: ["rev-parse", "--git-common-dir"],
                });
                const gitDirectory = path.resolve(target, common.stdout.trim());
                if (yield* ownsCwd(target))
                  return yield* new StorageMaintenanceError({
                    message:
                      "An agent or a command started in this worktree. Wait until it is done, then try again.",
                  });
                if (yield* keptPath(target, yield* settingsService.getSettings))
                  return yield* new StorageMaintenanceError({
                    message: "This worktree now contains a kept file.",
                  });
                yield* cleanupGit(
                  path.dirname(gitDirectory),
                  [
                    "-c",
                    "status.showUntrackedFiles=normal",
                    "--git-dir",
                    gitDirectory,
                    "worktree",
                    "remove",
                    target,
                  ],
                  "git worktree remove",
                );
                yield* gitManager.invalidateStatus(path.dirname(gitDirectory));
              }),
            );
            message = `Removed ${target}. Its chats and branch are kept.`;
          } else
            return yield* new StorageMaintenanceError({
              message: "This cleanup is not known here. Update SSHCode on both computers.",
            });
          preview = undefined;
          const report = yield* maintenancePreview;
          const result = {
            ...report,
            maintenance: { ...report.maintenance, ...(database ? { database } : {}), message },
            bytesFreed: database?.reclaimedBytes ?? 0,
          };
          yield* SubscriptionRef.set(reportRef, result);
          return result;
        }),
      )
      .pipe(
        Effect.mapError((cause) =>
          isStorageMaintenanceError(cause)
            ? cause
            : new StorageMaintenanceError({
                message: cleanupFailureReason(cause),
              }),
        ),
      );
  const removeDeletedSideChats = (id?: ThreadId) =>
    sideChats.removeDeleted(id).pipe(Effect.provideService(SqlClient.SqlClient, sql));
  const sweepChatTemp = Effect.gen(function* () {
    if (Option.isNone(chatTemp)) return;
    const states = yield* readTempStates.pipe(Effect.orElseSucceed(() => null));
    // A failed activity read cannot authorize deletion. ChatTemp rechecks its leases and identities.
    if (states !== null) yield* chatTemp.value.sweep(states, yield* Clock.currentTimeMillis);
  });
  const sweep = Effect.fn("StorageCleanup.sweep")(function* (
    trigger: StorageCleanupReport["trigger"],
  ) {
    const now = yield* Clock.currentTimeMillis;
    yield* removeDeletedSideChats();
    yield* sweepChatTemp;
    if (lastGitCleanup === null || intervalPassed(lastGitCleanup, now, DAY_MS)) {
      lastGitCleanup = (yield* cleanGit) ? null : now;
    }
    const serverSettings = yield* settingsService.getSettings;
    const settings = serverSettings.storageCleanup;
    const entries: StorageCleanupReportEntry[] = [];
    yield* cleanWorktrees(serverSettings, now, entries).pipe(
      Effect.catch((error) =>
        Effect.gen(function* () {
          entries.push({
            kind: "worktree",
            outcome: "failed",
            reason: cleanupFailureReason(error),
            path: null,
            threadId: null,
            threadTitle: null,
            bytes: null,
            files: null,
          });
          yield* Effect.logWarning("worktree cleanup failed", { error });
        }),
      ),
    );
    for (const category of [
      {
        kind: "browser-artifacts" as const,
        root: config.browserArtifactsDir,
        days: settings.browserArtifactsAfterDays,
        label: "browser artifacts",
      },
      {
        kind: "logs" as const,
        root: config.logsDir,
        days: settings.logsAfterDays,
        label: "rotated logs",
      },
    ]) {
      if (category.days === null) continue;
      const removed = { files: 0, bytes: 0 };
      yield* cleanFiles(category.root, category.days, now, category.kind === "logs", removed).pipe(
        Effect.map(({ files, bytes }) =>
          entries.push({
            kind: category.kind,
            outcome: files > 0 ? "removed" : "kept",
            reason: files === 0 ? "No expired files" : `Removed ${files} ${category.label}`,
            path: null,
            threadId: null,
            threadTitle: null,
            bytes: files > 0 ? bytes : null,
            files: files > 0 ? files : null,
          }),
        ),
        Effect.catch((error) =>
          Effect.gen(function* () {
            entries.push({
              kind: category.kind,
              outcome: "failed",
              reason: cleanupFailureReason(error),
              path: null,
              threadId: null,
              threadTitle: null,
              bytes: removed.files > 0 ? removed.bytes : null,
              files: removed.files > 0 ? removed.files : null,
            });
            yield* Effect.logWarning("storage file cleanup failed", { kind: category.kind, error });
          }),
        ),
      );
    }
    const counts = { removed: 0, kept: 0, failed: 0 };
    let bytesFreed = 0;
    for (const entry of entries) {
      counts[entry.outcome]++;
      if (entry.outcome !== "kept") bytesFreed += entry.bytes ?? 0;
    }
    const priority = (entry: StorageCleanupReportEntry) =>
      entry.outcome === "failed"
        ? 0
        : entry.outcome === "removed"
          ? 1
          : entry.kind === "worktree" && entry.threadId === null
            ? 2
            : 3;
    const latestReport: StorageCleanupReport = {
      trigger,
      startedAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
      finishedAt: DateTime.formatIso(yield* DateTime.now),
      entries: entries.sort((a, b) => priority(a) - priority(b)).slice(0, REPORT_ENTRY_LIMIT),
      counts,
      bytesFreed,
      omittedCount: Math.max(0, entries.length - REPORT_ENTRY_LIMIT),
    };
    // Someone may be reading a review and choosing what to remove, with buttons that still work.
    if (trigger === "manual" || preview === undefined || preview.expiresAt < now)
      yield* SubscriptionRef.set(reportRef, latestReport);
    return latestReport;
  });
  // At most one automatic sweep waits at a time. An automatic request made
  // while one is waiting joins it, since that sweep has not read any state yet.
  // Each manual run still gets its own sweep and report. The end of an agent process, several a
  // minute with many agents, asks for its scratch folder alone and not for a look at every worktree.
  const automaticSweepQueued = yield* Ref.make<"all" | "chat-temp" | null>(null);
  const automaticSweep = Ref.getAndSet(automaticSweepQueued, null).pipe(
    Effect.flatMap((asked) =>
      asked === "chat-temp" ? sweepChatTemp : Effect.asVoid(sweep("automatic")),
    ),
  );
  const worker = yield* makeDrainableWorker(
    (completion: Deferred.Deferred<StorageCleanupReport, ServerSettingsError> | undefined) =>
      completion === undefined
        ? automaticSweep.pipe(
            sweepGate.withPermits(1),
            Effect.catchCause((cause) => Effect.logWarning("storage cleanup failed", { cause })),
          )
        : sweep("manual").pipe(
            sweepGate.withPermits(1),
            Effect.exit,
            Effect.flatMap((exit) => Deferred.done(completion, exit)),
            Effect.asVoid,
          ),
  );
  const requestSweep = (kind: "all" | "chat-temp") =>
    Ref.modify(automaticSweepQueued, (queued) => [
      queued === null,
      kind === "all" ? kind : (queued ?? kind),
    ]).pipe(Effect.flatMap((first) => (first ? worker.enqueue(undefined) : Effect.void)));
  const runNow = Effect.gen(function* () {
    const completion = yield* Deferred.make<StorageCleanupReport, ServerSettingsError>();
    yield* worker.enqueue(completion);
    return yield* Deferred.await(completion);
  });

  const start = Effect.fn("StorageCleanup.start")(function* () {
    const unsubscribe = yield* terminals.subscribeMetadata((event) =>
      Effect.sync(() => {
        if (event.type === "snapshot") {
          liveTerminals.clear();
          for (const terminal of event.terminals) noteTerminal(terminal);
        } else if (event.type === "upsert") {
          noteTerminal(event.terminal);
        } else {
          const threadTerminals = liveTerminals.get(event.threadId);
          threadTerminals?.delete(event.terminalId);
          if (threadTerminals?.size === 0) liveTerminals.delete(event.threadId);
        }
      }),
    );
    yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
    const changes = yield* settingsService.subscribeChanges;
    const events = Orchestrator.streamDomainEventsFiltered(engine, {
      eventTypes: ["thread.deleted", "thread.archived", "provider-session.updated"],
    });
    let lastSettings = yield* settingsService.getSettings.pipe(Effect.orDie);
    if (Option.isSome(chatTemp)) {
      yield* forkParked(
        Stream.runForEach(chatTemp.value.released, () => requestSweep("chat-temp")),
      );
    }
    yield* forkParkedChore(
      requestSweep("all").pipe(
        Effect.andThen(worker.drain),
        Effect.repeat(Schedule.spaced("1 hour")),
        Effect.asVoid,
      ),
    );
    yield* forkParked(
      Stream.runForEach(changes, (settings) => {
        if (
          Equal.equals(settings.storageCleanup, lastSettings.storageCleanup) &&
          Equal.equals(settings.worktreeCleanup, lastSettings.worktreeCleanup) &&
          sameProjectWorktreePolicies(settings, lastSettings)
        )
          return Effect.void;
        lastSettings = settings;
        return requestSweep("all");
      }),
    );
    yield* forkParked(
      // A deleted thread's worktree waits for its sessions to end. Moving
      // between live statuses, such as running to ready, cannot free one.
      Stream.runForEach(events, (event) => {
        if (
          event.type !== "thread.deleted" &&
          event.type !== "thread.archived" &&
          !(
            event.type === "provider-session.updated" &&
            (event.payload.status === "stopped" || event.payload.status === "error")
          )
        )
          return Effect.void;
        const request = anyWorktreePolicy(lastSettings, (rules) => rules.worktreeOnDelete)
          ? requestSweep("all")
          : Option.isSome(chatTemp)
            ? requestSweep("chat-temp")
            : Effect.void;
        return event.type === "thread.deleted"
          ? removeDeletedSideChats(event.threadId).pipe(Effect.andThen(request))
          : request;
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Storage cleanup event stream failed", { cause }),
        ),
      ),
    );
  });
  yield* start();
  return StorageCleanup.of({
    runNow,
    maintain,
    latestReport: SubscriptionRef.get(reportRef),
    reports: SubscriptionRef.changes(reportRef),
    drain: worker.drain,
  });
});

export const layer = Layer.effect(StorageCleanup, make);
