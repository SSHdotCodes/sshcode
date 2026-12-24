// @effect-diagnostics nodeBuiltinImport:off
/**
 * WorkspaceScope - resolves the canonical host folders a restricted client
 * session (lacking `orchestration:operate`) is allowed to read, write, list,
 * search, or preview.
 *
 * Known workspace roots:
 * - active registered project roots (`ProjectStoreV2.listShells`)
 * - registered thread worktree paths (`ProjectionStoreV2.getThreadWorktreePaths`)
 * - non-private worktree directories under T3-managed worktree roots (an unclaimed spare's
 *   pool record makes it private; see `isPrivateWorktree`)
 * - the Scratch ("No project") folder (`ManagedProjectFolders.scratchRoot`)
 *
 * Restricted reads (sessions holding `filesystem:read` without
 * `orchestration:operate`) are additionally allowed to read files inside
 * `ServerConfig.attachmentsDir`. All checks operate on real paths with symlinks
 * resolved and never accept a filesystem root.
 *
 * @module WorkspaceScope
 */
import * as NodeFSP from "node:fs/promises";

import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  isFilesystemRoot,
  isPrivateWorktree,
  LEGACY_PARKED_WORKTREES_DIRECTORY,
  managedWorktreesDirectories,
  WARM_WORKTREES_DIRECTORY,
} from "../worktreesDirectory.ts";

export interface WorkspaceAllowedRoots {
  /** Canonical registered project roots, thread worktrees, and the scratch folder. */
  readonly projectRoots: ReadonlyArray<string>;
  /** Canonical T3-managed worktrees parent directories (matches strict non-private descendants). */
  readonly managedWorktreesDirs: ReadonlyArray<string>;
  /** Canonical app attachments directory (allowed for confined reads only, never writes). */
  readonly attachmentsDir: string | null;
}

export class WorkspaceRootOutsideAllowedScopeError extends Schema.TaggedError<WorkspaceRootOutsideAllowedScopeError>()(
  "WorkspaceRootOutsideAllowedScopeError",
  {
    cwd: Schema.String,
    resolvedCwd: Schema.optional(Schema.String),
  },
) {
  override get message(): string {
    return `Workspace root '${this.cwd}' must be a registered project, worktree, or scratch folder.`;
  }
}

/** Both paths must already be canonical real paths. */
export function isInsideRealRoot(realRoot: string, realTarget: string, path: Path.Path): boolean {
  const relative = path.relative(realRoot, realTarget);
  return (
    relative === "" ||
    (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative))
  );
}

/**
 * Managed worktree directories hold worktrees two levels down; the parent directory, its
 * per-repository containers and internal warm-pool metadata folders are not workspaces.
 */
export function isInsideManagedWorktreeRoot(
  realWorktreesDir: string,
  realTarget: string,
  path: Path.Path,
): boolean {
  const relative = path.relative(realWorktreesDir, realTarget);
  if (
    relative === "" ||
    relative === ".." ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    return false;
  }
  // Worktrees live at `<worktreesDir>/<repo>/<name>`. The repo folder is only a container and
  // can hold private spares next to real worktrees, so it is never a workspace itself.
  const [firstSegment, secondSegment] = relative.split(path.sep);
  return (
    secondSegment !== undefined &&
    firstSegment !== WARM_WORKTREES_DIRECTORY &&
    firstSegment !== LEGACY_PARKED_WORKTREES_DIRECTORY
  );
}

export function isPathWithinWorkspaceRoots(
  realTarget: string,
  roots: WorkspaceAllowedRoots,
  path: Path.Path,
): boolean {
  return (
    roots.projectRoots.some((root) => isInsideRealRoot(root, realTarget, path)) ||
    roots.managedWorktreesDirs.some((dir) => isInsideManagedWorktreeRoot(dir, realTarget, path))
  );
}

export function isPathWithinReadRoots(
  realTarget: string,
  roots: WorkspaceAllowedRoots,
  path: Path.Path,
): boolean {
  return (
    isPathWithinWorkspaceRoots(realTarget, roots, path) ||
    (roots.attachmentsDir !== null && isInsideRealRoot(roots.attachmentsDir, realTarget, path))
  );
}

/**
 * Resolves the canonical real path of an existing path, or for a missing leaf
 * resolves its deepest existing ancestor and rejoins the missing suffix.
 * Returns null for dangling symlinks or unreadable/invalid paths so callers
 * fail closed without leaking file existence.
 */
export const resolveDeepestRealPath = (
  candidatePath: string,
  path: Path.Path,
): Effect.Effect<string | null> =>
  Effect.tryPromise({
    try: async () => {
      const resolved = path.resolve(candidatePath);
      try {
        return await NodeFSP.realpath(resolved);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") return null;
        // A dangling symlink fails realpath with ENOENT even though lstat sees it.
        const isExistingEntry = await NodeFSP.lstat(resolved).then(
          () => true,
          () => false,
        );
        if (isExistingEntry) return null;
      }
      const suffix: string[] = [];
      let current = resolved;
      for (;;) {
        const parent = path.dirname(current);
        if (parent === current) return null;
        suffix.unshift(path.basename(current));
        current = parent;
        try {
          const realAncestor = await NodeFSP.realpath(current);
          return path.join(realAncestor, ...suffix);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") return null;
          const isExistingEntry = await NodeFSP.lstat(current).then(
            () => true,
            () => false,
          );
          if (isExistingEntry) return null;
        }
      }
    },
    catch: () => null,
  }).pipe(Effect.catch(() => Effect.succeed(null)));

const canonicalizeExistingDirectory = (
  candidatePath: string,
  path: Path.Path,
  home: string,
): Effect.Effect<string | null> =>
  Effect.tryPromise({
    try: async () => {
      const expanded = expandHomePath(candidatePath.trim(), home);
      if (!path.isAbsolute(expanded)) return null;
      const real = await NodeFSP.realpath(path.resolve(expanded));
      if (isFilesystemRoot(real, path)) return null;
      const stat = await NodeFSP.stat(real);
      return stat.isDirectory() ? real : null;
    },
    catch: () => null,
  }).pipe(Effect.catch(() => Effect.succeed(null)));

export class WorkspaceScope extends Context.Service<
  WorkspaceScope,
  {
    readonly allowedRoots: Effect.Effect<WorkspaceAllowedRoots>;
    /** Verifies `cwd` resolves inside a registered project, worktree, or scratch folder. */
    readonly assertWorkspaceCwd: (
      cwd: string,
      options?: { readonly expandHome?: boolean },
    ) => Effect.Effect<string, WorkspaceRootOutsideAllowedScopeError>;
    /** Returns true when `targetPath` resolves inside a registered project, worktree, scratch folder, or attachments dir. */
    readonly isReadPathAllowed: (
      targetPath: string,
      options?: { readonly expandHome?: boolean },
    ) => Effect.Effect<boolean>;
    /**
     * The real path `isReadPathAllowed` checked, or null when it is not allowed. Read this path,
     * not `targetPath`: a symlink swapped in after the check cannot redirect it.
     */
    readonly resolveReadPath: (
      targetPath: string,
      options?: { readonly expandHome?: boolean },
    ) => Effect.Effect<string | null>;
  }
>()("t3/workspace/WorkspaceScope") {}

export const make = Effect.gen(function* () {
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const config = yield* ServerConfig.ServerConfig;
  const projectStore = yield* ProjectStore.ProjectStoreV2;
  const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
  const managedFolders = yield* ManagedProjectFolders.ManagedProjectFolders;
  const serverSettings = yield* ServerSettings.ServerSettingsService;

  const allowedRoots: WorkspaceScope["Service"]["allowedRoots"] = Effect.gen(function* () {
    const home = yield* HostProcess.HomeDirectory;
    const [projects, threadWorktrees, scratchRootOption, settings] = yield* Effect.all([
      projectStore.listShells().pipe(Effect.orElseSucceed(() => [])),
      projectionStore
        .getThreadWorktreePaths({ includeArchived: true })
        .pipe(Effect.orElseSucceed(() => [])),
      managedFolders.scratchRoot.pipe(Effect.orElseSucceed(() => Option.none<string>())),
      serverSettings.getSettings.pipe(
        Effect.orElseSucceed(() => ({
          worktreesDirectory: "",
          previousWorktreesDirectories: [] as ReadonlyArray<string>,
        })),
      ),
    ]);

    const projectCandidates = [
      ...projects.map((project) => project.workspaceRoot),
      ...threadWorktrees.map((thread) => thread.worktreePath),
      ...(Option.isSome(scratchRootOption) ? [scratchRootOption.value] : []),
    ];
    const worktreesCandidates = managedWorktreesDirectories(
      settings,
      config.worktreesDir,
      path,
      home,
    );

    const [canonicalProjectRoots, canonicalWorktreesDirs, attachmentsDir] = yield* Effect.all([
      Effect.forEach(projectCandidates, (dir) => canonicalizeExistingDirectory(dir, path, home), {
        concurrency: 8,
      }),
      Effect.forEach(worktreesCandidates, (dir) => canonicalizeExistingDirectory(dir, path, home), {
        concurrency: 4,
      }),
      canonicalizeExistingDirectory(config.attachmentsDir, path, home),
    ]);

    return {
      projectRoots: [
        ...new Set(canonicalProjectRoots.filter((dir): dir is string => dir !== null)),
      ],
      managedWorktreesDirs: [
        ...new Set(canonicalWorktreesDirs.filter((dir): dir is string => dir !== null)),
      ],
      attachmentsDir,
    };
  });

  /**
   * An unclaimed spare sits at `<worktrees>/<repo>/<name>` like a real worktree, but only its
   * pool record says it is private. Paths reached through a known project root stay allowed.
   */
  const inPrivateSpare = Effect.fnUntraced(function* (
    realTarget: string,
    roots: WorkspaceAllowedRoots,
  ) {
    if (roots.projectRoots.some((root) => isInsideRealRoot(root, realTarget, path))) return false;
    for (const dir of roots.managedWorktreesDirs) {
      if (!isInsideManagedWorktreeRoot(dir, realTarget, path)) continue;
      const [repo, name] = path.relative(dir, realTarget).split(path.sep);
      if (repo === undefined || name === undefined) continue;
      if (yield* isPrivateWorktree(path.join(dir, repo, name), path, fs, dir)) return true;
    }
    return false;
  });

  const resolveCandidate = Effect.fnUntraced(function* (
    candidate: string,
    options?: { readonly expandHome?: boolean },
  ) {
    const trimmed = candidate.trim();
    const expanded = options?.expandHome
      ? expandHomePath(trimmed, yield* HostProcess.HomeDirectory)
      : trimmed;
    if (!path.isAbsolute(expanded)) return null;
    return yield* resolveDeepestRealPath(expanded, path);
  });

  const assertWorkspaceCwd: WorkspaceScope["Service"]["assertWorkspaceCwd"] = Effect.fn(
    "WorkspaceScope.assertWorkspaceCwd",
  )(function* (cwd, options) {
    const [roots, resolvedCwd] = yield* Effect.all([allowedRoots, resolveCandidate(cwd, options)]);
    if (
      resolvedCwd === null ||
      !isPathWithinWorkspaceRoots(resolvedCwd, roots, path) ||
      (yield* inPrivateSpare(resolvedCwd, roots))
    ) {
      return yield* new WorkspaceRootOutsideAllowedScopeError({
        cwd,
        ...(resolvedCwd !== null ? { resolvedCwd } : {}),
      });
    }
    return resolvedCwd;
  });

  const resolveReadPath: WorkspaceScope["Service"]["resolveReadPath"] = Effect.fn(
    "WorkspaceScope.resolveReadPath",
  )(function* (targetPath, options) {
    const [roots, resolvedTarget] = yield* Effect.all([
      allowedRoots,
      resolveCandidate(targetPath, options),
    ]);
    if (resolvedTarget === null || !isPathWithinReadRoots(resolvedTarget, roots, path)) return null;
    return (yield* inPrivateSpare(resolvedTarget, roots)) ? null : resolvedTarget;
  });

  const isReadPathAllowed: WorkspaceScope["Service"]["isReadPathAllowed"] = Effect.fn(
    "WorkspaceScope.isReadPathAllowed",
  )(function* (targetPath, options) {
    return (yield* resolveReadPath(targetPath, options)) !== null;
  });

  return WorkspaceScope.of({
    allowedRoots,
    assertWorkspaceCwd,
    isReadPathAllowed,
    resolveReadPath,
  });
});

export const layer = Layer.effect(WorkspaceScope, make);
