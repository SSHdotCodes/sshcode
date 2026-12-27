import {
  isLiveSubagentShell,
  isProviderNativeSubagentThread,
  type OrchestrationV2AppThread,
  type OrchestrationV2CheckpointScope,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";
import type { ProjectionStoreV2 } from "./ProjectionStore.ts";
import type * as ProjectStore from "./ProjectStore.ts";

const UNFINISHED_RUN_STATUSES = new Set(["queued", "preparing", "starting", "running", "waiting"]);
/** Not "failed": a session that failed can go on writing files. */
const STOPPED_SUBAGENT_STATUSES = new Set(["completed", "interrupted", "cancelled"]);

export const SHARED_WORKSPACE_RESTORE_MESSAGE =
  "File restore requires an isolated worktree. This workspace may contain changes from another chat. Rewind the chat without restoring files instead.";

// A checkpoint snapshots the whole checkout. Check at command admission and
// again before provider rollback so a newly shared worktree is rejected too.
export const isCheckpointRestoreIsolated = Effect.fn("orchestrationV2.isCheckpointRestoreIsolated")(
  function* (
    thread: Pick<OrchestrationV2AppThread, "id" | "worktreePath">,
    scope: Pick<OrchestrationV2CheckpointScope, "cwd">,
    dependencies: {
      readonly fileSystem: FileSystem.FileSystem;
      readonly projections: ProjectionStoreV2["Service"];
      readonly projects: ProjectStore.ProjectStoreV2["Service"];
      readonly path: Path.Path;
    },
  ) {
    const { fileSystem, projections, projects, path } = dependencies;
    const contains = (parent: string, child: string) => {
      const relative = path.relative(parent, child);
      return (
        relative === "" ||
        (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`))
      );
    };
    const worktreePath = thread.worktreePath;
    let shared = worktreePath == null;
    if (!shared && worktreePath !== null) {
      // Storage cleanup may have removed the worktree; rollback recreates it.
      const resolve = (target: string) =>
        fileSystem
          .realPath(target)
          .pipe(
            Effect.catch((error) =>
              error.reason._tag === "NotFound"
                ? Effect.succeed(path.resolve(target))
                : Effect.fail(error),
            ),
          );
      const cwd = yield* resolve(scope.cwd);
      const worktreeCwd = yield* resolve(worktreePath);
      shared = cwd !== worktreeCwd;
      if (!shared) {
        // After years nearly every chat worked somewhere else. Only those with a folder at, above
        // or below this one are looked at. A folder that cannot be read counts as one of them.
        const nearby = new Set<OrchestrationV2AppThread["id"]>();
        for (const used of yield* projections.getChatFolders()) {
          if (used.threadIds.every((id) => id === thread.id)) continue;
          let folder = used.folder;
          if (folder === null) {
            const project = yield* projects.get(used.projectId, { includeDeleted: true });
            if (Option.isNone(project)) return false;
            folder = project.value.workspaceRoot;
          }
          const near = yield* fileSystem.realPath(folder).pipe(
            Effect.map((usedCwd) => contains(cwd, usedCwd) || contains(usedCwd, cwd)),
            Effect.catch((error) => Effect.succeed(error.reason._tag !== "NotFound")),
          );
          if (near) for (const id of used.threadIds) nearby.add(id);
        }
        nearby.delete(thread.id);
        const shells = new Map<OrchestrationV2AppThread["id"], OrchestrationV2ThreadShell | null>();
        const shellOf = Effect.fnUntraced(function* (id: OrchestrationV2AppThread["id"]) {
          let shell = shells.get(id);
          if (shell === undefined) {
            shell = yield* projections.getThreadShell(id);
            shells.set(id, shell);
          }
          return shell;
        });
        // The subagent chain from a thread up to the one restoring, or undefined if it is not one.
        const subagentAncestors = Effect.fnUntraced(function* (
          candidate: OrchestrationV2ThreadShell,
        ) {
          const ancestors: OrchestrationV2AppThread["id"][] = [];
          const seen = new Set<string>();
          let current: OrchestrationV2ThreadShell | null = candidate;
          while (current !== null && !seen.has(current.id)) {
            seen.add(current.id);
            if (current.lineage.relationshipToParent !== "subagent") return undefined;
            const parentId: OrchestrationV2AppThread["id"] | null = current.lineage.parentThreadId;
            if (parentId === null) return undefined;
            ancestors.push(parentId);
            if (parentId === thread.id) return ancestors;
            current = yield* shellOf(parentId);
          }
          return undefined;
        });
        const parentTasks = new Map<
          OrchestrationV2AppThread["id"],
          ReadonlyArray<OrchestrationV2Subagent>
        >();
        const ancestorProviders = new Map<
          OrchestrationV2AppThread["id"],
          ReadonlyArray<OrchestrationV2ProviderThread>
        >();
        const checkedPaths = new Set<string>();
        for (const otherId of nearby) {
          const otherThread = yield* shellOf(otherId);
          if (otherThread === null) continue;
          const other = yield* projections.getCheckpointContext(otherThread.id);
          const nativeSubagent = isProviderNativeSubagentThread(otherThread);
          const ancestors = yield* subagentAncestors(otherThread);
          // A finished subagent of the restoring thread left its work in this checkout's history.
          // Native children can be runless; their completion lives on the parent's task record.
          if (
            otherThread.worktreePath === worktreePath &&
            (STOPPED_SUBAGENT_STATUSES.has(otherThread.status) ||
              (nativeSubagent && otherThread.status === "idle" && other.runs.length === 0)) &&
            otherThread.activeRunId === null &&
            !isLiveSubagentShell(otherThread) &&
            ancestors !== undefined &&
            !other.runs.some((run) => UNFINISHED_RUN_STATUSES.has(run.status)) &&
            otherThread.lineage.parentThreadId !== null &&
            otherThread.forkedFrom?.type === "node"
          ) {
            const parentId = otherThread.lineage.parentThreadId;
            const taskNodeId = otherThread.forkedFrom.nodeId;
            let tasks = parentTasks.get(parentId);
            if (tasks === undefined) {
              tasks = (yield* projections.getThreadRecords(parentId, ["subagents"])).subagents;
              parentTasks.set(parentId, tasks);
            }
            const task = tasks.find(
              (candidate) =>
                candidate.id === taskNodeId && candidate.childThreadId === otherThread.id,
            );
            if (
              task !== undefined &&
              STOPPED_SUBAGENT_STATUSES.has(task.status) &&
              task.origin === (nativeSubagent ? "provider_native" : "app_owned")
            ) {
              // The parent task can be complete even if a later turn in the child was stopped.
              if (
                !nativeSubagent &&
                task.status === "completed" &&
                otherThread.status === "completed"
              )
                continue;
              // Runless shells omit background work, and a Stop can leave a tool running; inspect
              // the raw records before restoring files.
              const { providerThreads, turnItems } = yield* projections.getThreadRecords(
                otherThread.id,
                ["providerThreads", "turnItems"],
                {
                  turnItemTypes: ["command_execution", "file_change", "dynamic_tool", "subagent"],
                  turnItemStatuses: ["pending", "running", "waiting"],
                },
              );
              if (
                turnItems.length === 0 &&
                !providerThreads.some(
                  (providerThread) =>
                    providerThread.status === "active" ||
                    (providerThread.pendingBackgroundTasks?.length ?? 0) > 0,
                )
              ) {
                // Claude can keep a child's unattributed background commands on an ancestor session.
                let pendingAncestorWork = false;
                for (const ancestorId of ancestors) {
                  let providers = ancestorProviders.get(ancestorId);
                  if (providers === undefined) {
                    const records = yield* projections.getThreadRecords(ancestorId, [
                      "providerThreads",
                    ]);
                    providers = records.providerThreads;
                    ancestorProviders.set(ancestorId, providers);
                  }
                  if (
                    providers.some(
                      (provider) =>
                        provider.providerInstanceId === task.providerInstanceId &&
                        (provider.pendingBackgroundTasks?.length ?? 0) > 0,
                    )
                  ) {
                    pendingAncestorWork = true;
                    break;
                  }
                }
                if (!pendingAncestorWork) continue;
              }
            }
          }
          const providerContext = yield* projections.getThreadProviderContext(otherThread.id);
          const paths = [
            otherThread.worktreePath,
            ...other.checkpointScopes.map((candidate) => candidate.cwd),
            // A failed turn can leave an errored session with a live event stream.
            // A session shared across threads keeps the cwd it was opened with,
            // often another thread's; each turn runs in the thread's own
            // worktree or project root, which this list already covers.
            ...providerContext.providerSessions
              .filter(
                (session) =>
                  session.status !== "stopped" &&
                  !session.capabilities.sessions.supportsMultipleProviderThreadsPerSession,
              )
              .map((session) => session.cwd),
          ].filter((value): value is string => value !== null);
          if (otherThread.worktreePath === null) {
            // A thread without a worktree works in its project's checkout.
            const project = yield* projects.get(otherThread.projectId, { includeDeleted: true });
            if (Option.isNone(project)) return false;
            paths.push(project.value.workspaceRoot);
          }
          for (const candidate of paths) {
            if (checkedPaths.has(candidate)) continue;
            checkedPaths.add(candidate);
            const otherCwd = yield* fileSystem
              .realPath(candidate)
              .pipe(
                Effect.catch((error) =>
                  error.reason._tag === "NotFound" ? Effect.succeed(null) : Effect.fail(error),
                ),
              );
            if (otherCwd !== null && (contains(cwd, otherCwd) || contains(otherCwd, cwd))) {
              shared = true;
              break;
            }
          }
          if (shared) break;
        }
      }
    }
    return !shared;
  },
);
