/**
 * WorkspacePaths - Effect service contract for workspace path handling.
 *
 * Owns normalization and validation of workspace roots plus safe resolution of
 * workspace-root-relative paths.
 *
 * @module WorkspacePaths
 */

import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";

export class WorkspaceRootNotExistsError extends Schema.TaggedError<WorkspaceRootNotExistsError>()(
  "WorkspaceRootNotExistsError",
  {
    workspaceRoot: Schema.String,
    normalizedWorkspaceRoot: Schema.String,
  },
) {
  override get message(): string {
    return `Workspace root does not exist: ${this.normalizedWorkspaceRoot}`;
  }
}

export class WorkspaceRootCreateFailedError extends Schema.TaggedError<WorkspaceRootCreateFailedError>()(
  "WorkspaceRootCreateFailedError",
  {
    workspaceRoot: Schema.String,
    normalizedWorkspaceRoot: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to create workspace root: ${this.normalizedWorkspaceRoot}`;
  }
}

export class WorkspaceRootStatFailedError extends Schema.TaggedError<WorkspaceRootStatFailedError>()(
  "WorkspaceRootStatFailedError",
  {
    workspaceRoot: Schema.String,
    normalizedWorkspaceRoot: Schema.String,
    phase: Schema.Literals(["validate-existing", "verify-created", "verify-readable"]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    if (this.phase === "verify-readable") {
      return `Failed to open workspace root '${this.normalizedWorkspaceRoot}' for reading.`;
    }
    return `Failed to stat workspace root '${this.normalizedWorkspaceRoot}' during '${this.phase}'.`;
  }
}

export class WorkspaceRootNotDirectoryError extends Schema.TaggedError<WorkspaceRootNotDirectoryError>()(
  "WorkspaceRootNotDirectoryError",
  {
    workspaceRoot: Schema.String,
    normalizedWorkspaceRoot: Schema.String,
  },
) {
  override get message(): string {
    return `Workspace root is not a directory: ${this.normalizedWorkspaceRoot}`;
  }
}

export class WorkspacePathOutsideRootError extends Schema.TaggedError<WorkspacePathOutsideRootError>()(
  "WorkspacePathOutsideRootError",
  {
    workspaceRoot: Schema.String,
    relativePath: Schema.String,
  },
) {
  override get message(): string {
    return `Workspace file path must be relative to the project root: ${this.relativePath}`;
  }
}

export const WorkspacePathsError = Schema.Union([
  WorkspaceRootNotExistsError,
  WorkspaceRootCreateFailedError,
  WorkspaceRootStatFailedError,
  WorkspaceRootNotDirectoryError,
  WorkspacePathOutsideRootError,
]);
export type WorkspacePathsError = typeof WorkspacePathsError.Type;

/** Service tag for workspace path normalization and resolution. */
export class WorkspacePaths extends Context.Service<
  WorkspacePaths,
  {
    /** Normalize a user-provided workspace root and verify it exists as a directory. */
    readonly normalizeWorkspaceRoot: (
      workspaceRoot: string,
      options?: { readonly createIfMissing?: boolean; readonly requireReadable?: boolean },
    ) => Effect.Effect<
      string,
      | WorkspaceRootNotExistsError
      | WorkspaceRootCreateFailedError
      | WorkspaceRootStatFailedError
      | WorkspaceRootNotDirectoryError
    >;
    /**
     * Resolve a relative path within a validated workspace root.
     *
     * Rejects absolute paths and traversal attempts outside the workspace root.
     */
    readonly resolveRelativePathWithinRoot: (input: {
      workspaceRoot: string;
      relativePath: string;
      /** A missing name must never fall back to a different file during editing. */
      exact?: boolean;
    }) => Effect.Effect<
      { absolutePath: string; relativePath: string },
      WorkspacePathOutsideRootError
    >;
    /**
     * Returns the normalized path when `workspaceRoot` is currently known to be
     * absent (ENOENT), without performing filesystem I/O.
     */
    readonly getKnownMissingWorkspaceRoot?: (workspaceRoot: string) => Effect.Effect<string | null>;
  }
>()("t3/workspace/WorkspacePaths") {}

const PROJECT_FILE_TIMEOUT_MS = 10_000;
// A started file call can't be cancelled: in a folder macOS blocks it holds one of libuv's 4 threads.
// So one runs at a time and keeps the permit until it returns, also after its caller gave up. The
// limit counts from when a call gets the permit: slow calls queue, all fail while one is overdue.
const projectFilePermit = Semaphore.makeUnsafe(1);
let projectFileCallStartedAt: number | undefined;

export const projectFileProbe = Effect.fnUntraced(function* <A, E, R>(
  call: Effect.Effect<A, E, R>,
) {
  const timedOut = PlatformError.systemError({
    _tag: "TimedOut",
    module: "FileSystem",
    method: "projectFileProbe",
  });
  const overdue = Effect.gen(function* () {
    while (true) {
      const now = yield* Clock.currentTimeMillis;
      const remaining = (projectFileCallStartedAt ?? now) + PROJECT_FILE_TIMEOUT_MS - now;
      if (remaining <= 0) return yield* timedOut;
      yield* Effect.sleep(remaining);
    }
  });
  const held = Effect.gen(function* () {
    projectFileCallStartedAt = yield* Clock.currentTimeMillis;
    return yield* call;
  }).pipe(
    Effect.ensuring(
      Effect.sync(() => {
        projectFileCallStartedAt = undefined;
      }),
    ),
    Effect.uninterruptible,
    projectFilePermit.withPermit,
  );
  return yield* Effect.acquireUseRelease(
    Effect.forkDetach(held),
    (fiber) => Effect.raceFirst(Fiber.join(fiber), overdue),
    (fiber) => Effect.sync(() => fiber.interruptUnsafe()),
  );
});

const MAX_MISSING_ROOTS = 512;
const MAX_MISSING_ROOT_WATCHERS = 32;
const MAX_ANCESTOR_WALK_DEPTH = 64;
const UNWATCHED_MISSING_ROOT_TTL_MS = 15_000;
/** A watcher says nothing when a folder further up is moved away, or a drive is mounted over it. */
const WATCHED_MISSING_ROOT_TTL_MS = 60_000;

interface MissingRootEntry {
  readonly normalizedRoot: string;
  readonly ancestor: string | null;
  readonly watchedChildPath: string | null;
  readonly expiresAt: number;
}

interface AncestorWatcher {
  readonly ancestor: string;
  readonly roots: Set<string>;
  fiber: Fiber.Fiber<void, never> | undefined;
  closed: boolean;
}

function toPosixRelativePath(input: string): string {
  return input.replaceAll("\\", "/");
}

export const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const serviceScope = yield* Effect.serviceOption(Scope.Scope);
  const platform = yield* HostProcess.Platform;
  const caseInsensitive = platform === "darwin" || platform === "win32";

  const missingRoots = new Map<string, MissingRootEntry>();
  const watchers = new Map<string, AncestorWatcher>();
  const inFlightValidations = new Map<
    string,
    Deferred.Deferred<FileSystem.File.Info | null, WorkspaceRootStatFailedError>
  >();
  let invalidationEpoch = 0;

  const pathsEqual = (left: string, right: string): boolean =>
    caseInsensitive ? left.toLowerCase() === right.toLowerCase() : left === right;

  const canonicalizeWorkspaceRoot = (workspaceRoot: string) =>
    Effect.map(HostProcess.HomeDirectory, (homeDirectory) =>
      path.resolve(expandHomePath(workspaceRoot.trim(), homeDirectory)),
    );

  const releaseWatcherIfEmpty = (ancestor: string): Effect.Effect<void> => {
    const watcher = watchers.get(ancestor);
    if (!watcher || watcher.roots.size > 0 || watcher.closed) {
      return Effect.void;
    }
    watcher.closed = true;
    watchers.delete(ancestor);
    return watcher.fiber ? Fiber.interrupt(watcher.fiber).pipe(Effect.ignore) : Effect.void;
  };

  const removeMissingEntry = (normalizedRoot: string): Effect.Effect<void> => {
    const existing = missingRoots.get(normalizedRoot);
    if (!existing) {
      return Effect.void;
    }
    missingRoots.delete(normalizedRoot);
    if (existing.ancestor === null) {
      return Effect.void;
    }
    const watcher = watchers.get(existing.ancestor);
    if (!watcher) {
      return Effect.void;
    }
    watcher.roots.delete(normalizedRoot);
    return releaseWatcherIfEmpty(existing.ancestor);
  };

  const clearMissingRootsAtOrAbove = (normalizedRoot: string): Effect.Effect<void> =>
    Effect.gen(function* () {
      invalidationEpoch += 1;
      let current = normalizedRoot;
      for (let depth = 0; depth <= MAX_ANCESTOR_WALK_DEPTH; depth += 1) {
        if (missingRoots.has(current)) {
          yield* removeMissingEntry(current);
        }
        const parent = path.dirname(current);
        if (parent === current) {
          break;
        }
        current = parent;
      }
    });

  const evictOldestMissingEntryIfFull = Effect.suspend(() => {
    if (missingRoots.size < MAX_MISSING_ROOTS) {
      return Effect.void;
    }
    const oldestKey = missingRoots.keys().next().value;
    return oldestKey === undefined ? Effect.void : removeMissingEntry(oldestKey);
  });

  const statWorkspaceRoot = Effect.fn("WorkspacePaths.statWorkspaceRoot")(function* (
    workspaceRoot: string,
    normalizedWorkspaceRoot: string,
    phase: WorkspaceRootStatFailedError["phase"],
  ) {
    return yield* fileSystem.stat(normalizedWorkspaceRoot).pipe(
      Effect.matchEffect({
        onFailure: (cause) =>
          cause.reason._tag === "NotFound"
            ? Effect.succeed(null)
            : Effect.fail(
                new WorkspaceRootStatFailedError({
                  workspaceRoot,
                  normalizedWorkspaceRoot,
                  phase,
                  cause,
                }),
              ),
        onSuccess: Effect.succeed,
      }),
    );
  });

  const findWatchTarget = (
    normalizedRoot: string,
  ): Effect.Effect<
    | { readonly kind: "ancestor"; readonly ancestor: string; readonly watchedChildPath: string }
    | { readonly kind: "unwatchable" }
    | { readonly kind: "error" }
  > =>
    Effect.gen(function* () {
      let child = normalizedRoot;
      for (let depth = 0; depth < MAX_ANCESTOR_WALK_DEPTH; depth += 1) {
        const parent = path.dirname(child);
        if (parent === child) {
          return { kind: "unwatchable" } as const;
        }
        const parentStat = yield* fileSystem.stat(parent).pipe(
          Effect.match({
            onFailure: (cause) =>
              cause.reason._tag === "NotFound"
                ? ({ kind: "not-found" } as const)
                : ({ kind: "error" } as const),
            onSuccess: (info) => ({ kind: "found", info }) as const,
          }),
        );
        if (parentStat.kind === "error") {
          return { kind: "error" } as const;
        }
        if (parentStat.kind === "found") {
          if (parentStat.info.type === "Directory") {
            return { kind: "ancestor", ancestor: parent, watchedChildPath: child } as const;
          }
          const grandParent = path.dirname(parent);
          return grandParent !== parent
            ? ({ kind: "ancestor", ancestor: grandParent, watchedChildPath: parent } as const)
            : ({ kind: "unwatchable" } as const);
        }
        child = parent;
      }
      return { kind: "unwatchable" } as const;
    });

  const handleAncestorEvent = (
    ancestor: string,
    event: FileSystem.WatchEvent,
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      const watcher = watchers.get(ancestor);
      if (!watcher || watcher.closed) {
        return;
      }
      const changedPath = event.path.length > 0 ? path.resolve(ancestor, event.path) : null;
      const toClear: Array<string> = [];
      for (const root of watcher.roots) {
        const entry = missingRoots.get(root);
        if (!entry) {
          // Still being checked. This event may be its folder, so its answer is not remembered.
          invalidationEpoch += 1;
          continue;
        }
        if (
          changedPath === null ||
          pathsEqual(changedPath, ancestor) ||
          // Linux names the watched folder itself when it is removed or moved: this watcher ends.
          pathsEqual(event.path, path.basename(ancestor)) ||
          pathsEqual(changedPath, entry.normalizedRoot) ||
          (entry.watchedChildPath !== null && pathsEqual(changedPath, entry.watchedChildPath))
        ) {
          toClear.push(root);
        }
      }
      if (toClear.length > 0) {
        invalidationEpoch += 1;
        for (const root of toClear) {
          yield* removeMissingEntry(root);
        }
      } else {
        yield* releaseWatcherIfEmpty(ancestor);
      }
    });

  const attachWatcher = (
    ancestor: string,
    normalizedRoot: string,
    watchScope: Scope.Scope,
  ): Effect.Effect<{ readonly watched: boolean }> =>
    Effect.gen(function* () {
      const existing = watchers.get(ancestor);
      if (existing && !existing.closed) {
        existing.roots.add(normalizedRoot);
        return { watched: true } as const;
      }
      if (watchers.size >= MAX_MISSING_ROOT_WATCHERS) {
        return { watched: false } as const;
      }
      let startupDone = false;
      let started = false;
      const watcher: AncestorWatcher = {
        ancestor,
        roots: new Set([normalizedRoot]),
        fiber: undefined,
        closed: false,
      };
      watchers.set(ancestor, watcher);
      const cleanup = Effect.sync(() => {
        if (watcher.closed) {
          return;
        }
        watcher.closed = true;
        if (watchers.get(ancestor) === watcher) {
          watchers.delete(ancestor);
        }
        if (watcher.roots.size > 0) {
          if (startupDone) {
            invalidationEpoch += 1;
          }
          for (const root of watcher.roots) {
            const entry = missingRoots.get(root);
            if (entry?.ancestor === ancestor) {
              missingRoots.delete(root);
            }
          }
          watcher.roots.clear();
        }
      });
      const fiber = yield* Effect.sync(() => {
        started = true;
      }).pipe(
        Effect.andThen(
          Stream.runForEach(fileSystem.watch(ancestor), (event) =>
            handleAncestorEvent(ancestor, event),
          ),
        ),
        Effect.catch(() => Effect.void),
        Effect.ensuring(cleanup),
        Effect.forkIn(watchScope, { startImmediately: true }),
      );
      watcher.fiber = fiber;
      startupDone = true;
      if (!started || watcher.closed) {
        watcher.closed = true;
        if (watchers.get(ancestor) === watcher) {
          watchers.delete(ancestor);
        }
        watcher.roots.clear();
        return { watched: false } as const;
      }
      return { watched: true } as const;
    });

  const getValidMissingEntry = (normalizedRoot: string): Effect.Effect<MissingRootEntry | null> =>
    Effect.gen(function* () {
      const entry = missingRoots.get(normalizedRoot);
      if (!entry) {
        return null;
      }
      if ((yield* Clock.currentTimeMillis) < entry.expiresAt) {
        // Refresh LRU order.
        missingRoots.delete(normalizedRoot);
        missingRoots.set(normalizedRoot, entry);
        return entry;
      }
      yield* removeMissingEntry(normalizedRoot);
      return null;
    });

  const rememberMissingRoot = (
    workspaceRoot: string,
    normalizedRoot: string,
    startedEpoch: number,
  ): Effect.Effect<FileSystem.File.Info | null, WorkspaceRootStatFailedError> =>
    Effect.gen(function* () {
      if (invalidationEpoch !== startedEpoch) {
        return null;
      }
      const target = yield* findWatchTarget(normalizedRoot);
      if (target.kind === "error" || invalidationEpoch !== startedEpoch) {
        return null;
      }
      let watched = false;
      let ancestor: string | null = null;
      let watchedChildPath: string | null = null;
      if (target.kind === "ancestor" && Option.isSome(serviceScope)) {
        ancestor = target.ancestor;
        watchedChildPath = target.watchedChildPath;
        const attached = yield* attachWatcher(ancestor, normalizedRoot, serviceScope.value);
        watched = attached.watched;
        if (!watched) {
          ancestor = null;
          watchedChildPath = null;
        }
      }
      if (watched) {
        // Close the race window where the directory was created between the initial
        // ENOENT stat and the watcher covering this root: a new OS watcher may not be
        // active yet, and an existing one ignored events for roots it did not hold.
        const verified = yield* statWorkspaceRoot(
          workspaceRoot,
          normalizedRoot,
          "validate-existing",
        ).pipe(
          Effect.tapError(() =>
            ancestor !== null
              ? Effect.suspend(() => {
                  watchers.get(ancestor!)?.roots.delete(normalizedRoot);
                  return releaseWatcherIfEmpty(ancestor!);
                })
              : Effect.void,
          ),
        );
        if (verified !== null) {
          if (ancestor !== null) {
            watchers.get(ancestor)?.roots.delete(normalizedRoot);
            yield* releaseWatcherIfEmpty(ancestor);
          }
          yield* clearMissingRootsAtOrAbove(normalizedRoot);
          return verified;
        }
        // A folder on the way may have appeared too, and the root's own event comes from within it.
        const now = yield* findWatchTarget(normalizedRoot);
        if (
          now.kind !== "ancestor" ||
          now.ancestor !== ancestor ||
          invalidationEpoch !== startedEpoch ||
          watchers.get(ancestor!)?.closed
        ) {
          if (ancestor !== null) {
            watchers.get(ancestor)?.roots.delete(normalizedRoot);
            yield* releaseWatcherIfEmpty(ancestor);
          }
          return null;
        }
      }
      if (invalidationEpoch !== startedEpoch) {
        if (ancestor !== null) {
          watchers.get(ancestor)?.roots.delete(normalizedRoot);
          yield* releaseWatcherIfEmpty(ancestor);
        }
        return null;
      }
      yield* evictOldestMissingEntryIfFull;
      const now = yield* Clock.currentTimeMillis;
      missingRoots.delete(normalizedRoot);
      missingRoots.set(normalizedRoot, {
        normalizedRoot,
        ancestor,
        watchedChildPath,
        expiresAt: now + (watched ? WATCHED_MISSING_ROOT_TTL_MS : UNWATCHED_MISSING_ROOT_TTL_MS),
      });
      return null;
    });

  const validateExistingCoalesced = (
    workspaceRoot: string,
    normalizedWorkspaceRoot: string,
  ): Effect.Effect<FileSystem.File.Info | null, WorkspaceRootStatFailedError> =>
    Effect.suspend(() => {
      const existing = inFlightValidations.get(normalizedWorkspaceRoot);
      if (existing) {
        return Deferred.await(existing).pipe(
          Effect.mapError((error) =>
            error.workspaceRoot === workspaceRoot
              ? error
              : new WorkspaceRootStatFailedError({
                  workspaceRoot,
                  normalizedWorkspaceRoot: error.normalizedWorkspaceRoot,
                  phase: error.phase,
                  cause: error.cause,
                }),
          ),
        );
      }
      const deferred = Deferred.makeUnsafe<
        FileSystem.File.Info | null,
        WorkspaceRootStatFailedError
      >();
      inFlightValidations.set(normalizedWorkspaceRoot, deferred);
      const startedEpoch = invalidationEpoch;
      const runValidation = statWorkspaceRoot(
        workspaceRoot,
        normalizedWorkspaceRoot,
        "validate-existing",
      ).pipe(
        Effect.flatMap((info) =>
          info !== null
            ? clearMissingRootsAtOrAbove(normalizedWorkspaceRoot).pipe(Effect.as(info))
            : rememberMissingRoot(workspaceRoot, normalizedWorkspaceRoot, startedEpoch),
        ),
        Effect.onExit((exit) => {
          if (inFlightValidations.get(normalizedWorkspaceRoot) === deferred) {
            inFlightValidations.delete(normalizedWorkspaceRoot);
          }
          return Deferred.done(deferred, exit).pipe(Effect.asVoid);
        }),
      );
      const forkValidation = Option.isSome(serviceScope)
        ? Effect.forkIn(runValidation, serviceScope.value, { startImmediately: true })
        : Effect.forkDetach(runValidation, { startImmediately: true });
      return forkValidation.pipe(Effect.andThen(Deferred.await(deferred)));
    });

  const getKnownMissingWorkspaceRoot: NonNullable<
    WorkspacePaths["Service"]["getKnownMissingWorkspaceRoot"]
  > = (workspaceRoot) =>
    canonicalizeWorkspaceRoot(workspaceRoot).pipe(
      Effect.flatMap((normalizedWorkspaceRoot) =>
        getValidMissingEntry(normalizedWorkspaceRoot).pipe(
          Effect.map((entry) => (entry !== null ? normalizedWorkspaceRoot : null)),
        ),
      ),
    );

  const normalizeWorkspaceRoot: WorkspacePaths["Service"]["normalizeWorkspaceRoot"] = Effect.fn(
    "WorkspacePaths.normalizeWorkspaceRoot",
  )(function* (workspaceRoot, options) {
    const normalizedWorkspaceRoot = yield* canonicalizeWorkspaceRoot(workspaceRoot);
    if (!options?.createIfMissing) {
      const knownMissing = yield* getValidMissingEntry(normalizedWorkspaceRoot);
      if (knownMissing !== null) {
        return yield* new WorkspaceRootNotExistsError({
          workspaceRoot,
          normalizedWorkspaceRoot,
        });
      }
    }
    let workspaceStat = options?.createIfMissing
      ? yield* statWorkspaceRoot(workspaceRoot, normalizedWorkspaceRoot, "validate-existing")
      : yield* validateExistingCoalesced(workspaceRoot, normalizedWorkspaceRoot);
    if (workspaceStat && options?.createIfMissing) {
      yield* clearMissingRootsAtOrAbove(normalizedWorkspaceRoot);
    }
    if (!workspaceStat && options?.createIfMissing) {
      yield* fileSystem.makeDirectory(normalizedWorkspaceRoot, { recursive: true }).pipe(
        Effect.mapError(
          (cause) =>
            new WorkspaceRootCreateFailedError({
              workspaceRoot,
              normalizedWorkspaceRoot,
              cause,
            }),
        ),
      );
      yield* clearMissingRootsAtOrAbove(normalizedWorkspaceRoot);
      workspaceStat = yield* statWorkspaceRoot(
        workspaceRoot,
        normalizedWorkspaceRoot,
        "verify-created",
      );
    }
    if (!workspaceStat) {
      return yield* new WorkspaceRootNotExistsError({
        workspaceRoot,
        normalizedWorkspaceRoot,
      });
    }
    if (workspaceStat.type !== "Directory") {
      return yield* new WorkspaceRootNotDirectoryError({
        workspaceRoot,
        normalizedWorkspaceRoot,
      });
    }
    // Both Linux and macOS can allow stat on a folder we cannot open for reading.
    // Only check when choosing a project folder, so background lookups never prompt.
    if (options?.requireReadable && (platform === "darwin" || platform === "linux")) {
      yield* Effect.scoped(fileSystem.open(normalizedWorkspaceRoot, { flag: "r" })).pipe(
        Effect.mapError(
          (cause) =>
            new WorkspaceRootStatFailedError({
              workspaceRoot,
              normalizedWorkspaceRoot,
              phase: "verify-readable",
              cause,
            }),
        ),
      );
    }
    return normalizedWorkspaceRoot;
  });

  const resolveRelativePathWithinRoot: WorkspacePaths["Service"]["resolveRelativePathWithinRoot"] =
    Effect.fn("WorkspacePaths.resolveRelativePathWithinRoot")(function* (input) {
      const trimmedPath = input.exact ? input.relativePath : input.relativePath.trim();
      // Agents write paths with spaces around them. A name on disk can have them as well.
      const isExact =
        trimmedPath !== input.relativePath &&
        !path.isAbsolute(input.relativePath) &&
        (yield* fileSystem
          .exists(path.resolve(input.workspaceRoot, input.relativePath))
          .pipe(Effect.orElseSucceed(() => false)));
      const normalizedInputPath = isExact ? input.relativePath : trimmedPath;
      if (path.isAbsolute(normalizedInputPath)) {
        return yield* new WorkspacePathOutsideRootError({
          workspaceRoot: input.workspaceRoot,
          relativePath: input.relativePath,
        });
      }

      const absolutePath = path.resolve(input.workspaceRoot, normalizedInputPath);
      const relativeToRoot = toPosixRelativePath(path.relative(input.workspaceRoot, absolutePath));
      if (
        relativeToRoot.length === 0 ||
        relativeToRoot === "." ||
        relativeToRoot.startsWith("../") ||
        relativeToRoot === ".." ||
        path.isAbsolute(relativeToRoot)
      ) {
        return yield* new WorkspacePathOutsideRootError({
          workspaceRoot: input.workspaceRoot,
          relativePath: input.relativePath,
        });
      }

      return {
        absolutePath,
        relativePath: relativeToRoot,
      };
    });

  return WorkspacePaths.of({
    normalizeWorkspaceRoot,
    resolveRelativePathWithinRoot,
    getKnownMissingWorkspaceRoot,
  });
});

export const layer = Layer.effect(WorkspacePaths, make);
