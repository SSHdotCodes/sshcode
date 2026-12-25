import type { ProjectId, ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import { isUncPath } from "@t3tools/shared/path";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  managedWorktreesDirectories,
  isFilesystemRoot,
  isPrivateWorktree,
} from "../worktreesDirectory.ts";
import { withWorkspaceLease } from "./workspaceLease.ts";
import { isInsideRealRoot, resolveDeepestRealPath } from "./WorkspaceScope.ts";

export interface WorktreeThread {
  readonly id: ThreadId;
  readonly projectId: ProjectId;
  readonly worktreePath: string | null;
  readonly branch: string | null;
}

export class WorktreeRecreateError extends Schema.TaggedError<WorktreeRecreateError>()(
  "WorktreeRecreateError",
  { worktreePath: Schema.String, branch: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Could not restore the checkout for branch '${this.branch}' at ${this.worktreePath}.`;
  }
}

export class ThreadWorktreeRestore extends Context.Service<
  ThreadWorktreeRestore,
  {
    /** A provider start already holds this lease and may also recover missing custom checkouts. */
    readonly restore: (
      thread: WorktreeThread,
      mode?: "turn-start",
    ) => Effect.Effect<void, WorktreeRecreateError>;
  }
>()("t3/workspace/restoreMissingWorktree/ThreadWorktreeRestore") {}

/** Runs under the caller's workspace lease. Restore only the recorded branch. */
export const makeRestoreMissingWorktree = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const projects = yield* ProjectService.ProjectService;
  const git = yield* GitWorkflowService.GitWorkflowService;
  // Git accepts an existing empty directory. Leave every file, junction and
  // dependency folder alone, including anything a user added since cleanup.
  const isEmptyCheckout = (folder: string) =>
    Effect.gen(function* () {
      if ((yield* fs.readDirectory(folder)).length !== 0) return false;
      const parent = yield* fs.realPath(path.dirname(folder));
      return (yield* fs.realPath(folder)) === path.join(parent, path.basename(folder));
    }).pipe(Effect.orElseSucceed(() => false));
  return Effect.fn("restoreMissingWorktree")(function* (
    thread: WorktreeThread,
    mayRestore?: (folder: string) => Effect.Effect<boolean>,
    mode?: "turn-start",
  ) {
    const { worktreePath, branch } = thread;
    if (worktreePath === null || branch === null) return;
    // The normal path does one lookup, even for a long-lived chat.
    if (
      mayRestore &&
      (yield* fs.exists(path.join(worktreePath, ".git")).pipe(Effect.orElseSucceed(() => true)))
    )
      return;
    const exists = yield* fs.exists(worktreePath).pipe(Effect.orElseSucceed(() => true));
    if (exists && (!mayRestore || !(yield* isEmptyCheckout(worktreePath)))) return;
    const managedOnly = mayRestore !== undefined && (exists || mode !== "turn-start");
    if (managedOnly && !(yield* mayRestore(worktreePath))) return;
    const failed = (cause: unknown) => new WorktreeRecreateError({ worktreePath, branch, cause });
    const project = yield* projects.getById(thread.projectId).pipe(Effect.mapError(failed));
    if (Option.isNone(project)) return yield* failed("Project unavailable");
    const cwd = project.value.workspaceRoot;
    if (managedOnly && (isUncPath(cwd) || cwd.startsWith("//"))) return;
    const real = (yield* resolveDeepestRealPath(worktreePath, path)) ?? worktreePath;
    // A folder on a drive that is not plugged in cannot be made. Stop at that, before Git forgets
    // the checkout: it is whole again as soon as the drive is back.
    yield* fs
      .makeDirectory(path.dirname(worktreePath), { recursive: true })
      .pipe(
        Effect.andThen(git.pruneWorktrees({ cwd, only: { path: real, branch } })),
        Effect.andThen(git.createWorktree({ cwd, refName: branch, path: worktreePath })),
        Effect.mapError(failed),
      );
  });
});

// Extra entry points may only recreate checkouts in SSHCode's own folders.
export const makeManagedWorktreeRestore = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const settings = yield* ServerSettings.ServerSettingsService;
  const home = yield* HostProcess.HomeDirectory;
  const restore = yield* makeRestoreMissingWorktree;
  const mayRestore = Effect.fnUntraced(function* (folder: string) {
    const current = yield* settings.getSettings.pipe(Effect.orElseSucceed(() => null));
    if (!current) return false;
    const real = yield* resolveDeepestRealPath(folder, path);
    if (!real) return false;
    for (const root of managedWorktreesDirectories(current, config.worktreesDir, path, home)) {
      if (isUncPath(root)) continue;
      const parent = yield* resolveDeepestRealPath(root, path);
      if (
        parent &&
        !isFilesystemRoot(parent, path) &&
        parent !== real &&
        isInsideRealRoot(parent, real, path) &&
        !(yield* isPrivateWorktree(real, path, fs, parent))
      )
        return true;
    }
    return false;
  });
  return (
    thread: WorktreeThread,
    mode?: "turn-start",
  ): Effect.Effect<void, WorktreeRecreateError> => {
    const folder = thread.worktreePath;
    return folder !== null && !isUncPath(folder) && path.resolve(folder) === folder
      ? restore(thread, mayRestore, mode)
      : mode === "turn-start"
        ? restore(thread)
        : Effect.void;
  };
});

export const layerThreadWorktreeRestore = Layer.effect(
  ThreadWorktreeRestore,
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const restore = yield* makeManagedWorktreeRestore;
    return ThreadWorktreeRestore.of({
      restore: (thread, mode) =>
        mode === "turn-start"
          ? restore(thread, mode)
          : thread.worktreePath === null || thread.branch === null
            ? Effect.void
            : withWorkspaceLease(path.resolve(thread.worktreePath), restore(thread)),
    });
  }),
);
