import * as NodeServices from "@effect/platform-node/NodeServices";
import { it, describe, expect } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as WorkspacePaths from "./WorkspacePaths.ts";

const layerTest = Layer.empty.pipe(
  Layer.provideMerge(WorkspacePaths.layer),
  Layer.provideMerge(NodeServices.layer),
);

const makeTempDir = Effect.fn("makeTempDir")(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.makeTempDirectoryScoped({
    prefix: "t3code-project-paths-",
  });
});

const writeTextFile = Effect.fn("writeTextFile")(function* (
  cwd: string,
  relativePath: string,
  contents = "",
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const absolutePath = path.join(cwd, relativePath);
  yield* fileSystem
    .makeDirectory(path.dirname(absolutePath), { recursive: true })
    .pipe(Effect.orDie);
  yield* fileSystem.writeFileString(absolutePath, contents).pipe(Effect.orDie);
});

it.layer(layerTest)("WorkspacePathsLive", (it) => {
  describe("normalizeWorkspaceRoot", () => {
    it.effect("resolves an existing directory", () =>
      Effect.gen(function* () {
        const workspacePaths = yield* WorkspacePaths.WorkspacePaths;
        const cwd = yield* makeTempDir();

        const resolved = yield* workspacePaths.normalizeWorkspaceRoot(cwd);

        expect(resolved).toBe(cwd);
      }),
    );

    it.effect("rejects missing directories", () =>
      Effect.gen(function* () {
        const workspacePaths = yield* WorkspacePaths.WorkspacePaths;
        const cwd = yield* makeTempDir();
        const path = yield* Path.Path;

        const error = yield* workspacePaths
          .normalizeWorkspaceRoot(path.join(cwd, "missing"))
          .pipe(Effect.flip);

        expect(error.message).toContain("Workspace root does not exist:");
      }),
    );

    it.effect("creates missing directories when createIfMissing is enabled", () =>
      Effect.gen(function* () {
        const workspacePaths = yield* WorkspacePaths.WorkspacePaths;
        const fileSystem = yield* FileSystem.FileSystem;
        const cwd = yield* makeTempDir();
        const path = yield* Path.Path;
        const missingPath = path.join(cwd, "nested", "new-project");

        const resolved = yield* workspacePaths.normalizeWorkspaceRoot(missingPath, {
          createIfMissing: true,
        });
        const stat = yield* fileSystem.stat(resolved);

        expect(resolved).toBe(missingPath);
        expect(stat.type).toBe("Directory");
      }),
    );

    it.effect("rejects file paths", () =>
      Effect.gen(function* () {
        const workspacePaths = yield* WorkspacePaths.WorkspacePaths;
        const cwd = yield* makeTempDir();
        const path = yield* Path.Path;
        const filePath = path.join(cwd, "README.md");
        yield* writeTextFile(cwd, "README.md", "# hi\n");

        const error = yield* workspacePaths.normalizeWorkspaceRoot(filePath).pipe(Effect.flip);

        expect(error.message).toContain("Workspace root is not a directory:");
      }),
    );

    it.effect("preserves non-NotFound stat failures while validating the root", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const workspacePaths = yield* WorkspacePaths.make.pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fileSystem,
            stat: (path) =>
              Effect.fail(
                PlatformError.systemError({
                  _tag: "PermissionDenied",
                  module: "FileSystem",
                  method: "stat",
                  pathOrDescriptor: String(path),
                  description: "Test PermissionDenied stat failure.",
                }),
              ),
          }),
        );
        const path = yield* Path.Path;
        const workspaceRoot = " ./permission-denied ";
        const normalizedWorkspaceRoot = path.resolve(workspaceRoot.trim());

        const error = yield* workspacePaths.normalizeWorkspaceRoot(workspaceRoot).pipe(Effect.flip);

        expect(error).toBeInstanceOf(WorkspacePaths.WorkspaceRootStatFailedError);
        expect(error).toMatchObject({
          workspaceRoot,
          normalizedWorkspaceRoot,
          phase: "validate-existing",
        });
      }),
    );

    it.effect("preserves stat failures while verifying a newly created root", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        let statCalls = 0;
        const workspacePaths = yield* WorkspacePaths.make.pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fileSystem,
            stat: (path) => {
              statCalls += 1;
              const reason = statCalls === 1 ? "NotFound" : "PermissionDenied";
              return Effect.fail(
                PlatformError.systemError({
                  _tag: reason,
                  module: "FileSystem",
                  method: "stat",
                  pathOrDescriptor: String(path),
                  description: `Test ${reason} stat failure.`,
                }),
              );
            },
            makeDirectory: () => Effect.void,
          }),
        );
        const path = yield* Path.Path;
        const workspaceRoot = " ./created-then-unreadable ";
        const normalizedWorkspaceRoot = path.resolve(workspaceRoot.trim());

        const error = yield* workspacePaths
          .normalizeWorkspaceRoot(workspaceRoot, { createIfMissing: true })
          .pipe(Effect.flip);

        expect(error).toBeInstanceOf(WorkspacePaths.WorkspaceRootStatFailedError);
        expect(error).toMatchObject({
          workspaceRoot,
          normalizedWorkspaceRoot,
          phase: "verify-created",
        });
      }),
    );

    it.effect(
      "skips repeat ENOENT stats for a deleted chat root until the directory exists again",
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const baseFs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const parentDir = yield* makeTempDir();
            const scratchRoot = path.join(parentDir, "chat-scratch-1");
            const watchEvents = yield* PubSub.unbounded<FileSystem.WatchEvent>();
            let targetStatCalls = 0;
            let activeWatchers = 0;

            const watchedFs = FileSystem.FileSystem.of({
              ...baseFs,
              stat: (filePath) =>
                Effect.suspend(() => {
                  if (path.resolve(filePath) === scratchRoot) {
                    targetStatCalls += 1;
                  }
                  return baseFs.stat(filePath);
                }),
              watch: (watchPath) =>
                Stream.unwrap(
                  Effect.acquireRelease(
                    Effect.sync(() => {
                      activeWatchers += 1;
                      return watchPath;
                    }),
                    () =>
                      Effect.sync(() => {
                        activeWatchers -= 1;
                      }),
                  ).pipe(Effect.as(Stream.fromPubSub(watchEvents))),
                ),
            });

            const workspacePaths = yield* WorkspacePaths.make.pipe(
              Effect.provideService(FileSystem.FileSystem, watchedFs),
            );

            // First call resolves ENOENT and installs the ancestor watcher; next 10 calls skip stat.
            for (let attempt = 0; attempt < 11; attempt += 1) {
              const error = yield* workspacePaths
                .normalizeWorkspaceRoot(scratchRoot)
                .pipe(Effect.flip);
              expect(error).toBeInstanceOf(WorkspacePaths.WorkspaceRootNotExistsError);
            }
            const statsWhileMissing = targetStatCalls;
            expect(statsWhileMissing).toBeLessThanOrEqual(2);
            expect(activeWatchers).toBe(1);

            // Recreate the directory and deliver the ancestor watch event -> recovers and releases watcher.
            yield* baseFs.makeDirectory(scratchRoot, { recursive: true });
            yield* PubSub.publish(watchEvents, {
              _tag: "Create",
              path: path.basename(scratchRoot),
            } satisfies FileSystem.WatchEvent);
            yield* Effect.yieldNow;

            const recovered = yield* workspacePaths.normalizeWorkspaceRoot(scratchRoot);
            expect(recovered).toBe(scratchRoot);
            expect(activeWatchers).toBe(0);
          }),
        ),
    );

    it.effect("rechecks a root created before it joins an existing ancestor watcher", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const baseFs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const parentDir = yield* makeTempDir();
          const firstRoot = path.join(parentDir, "first-chat-root");
          const secondRoot = path.join(parentDir, "second-chat-root");
          const watchEvents = yield* PubSub.unbounded<FileSystem.WatchEvent>();
          let raced = false;

          const racingFs = FileSystem.FileSystem.of({
            ...baseFs,
            stat: (filePath) =>
              Effect.gen(function* () {
                const result = yield* baseFs.stat(filePath).pipe(Effect.result);
                if (!raced && path.resolve(filePath) === secondRoot) {
                  raced = true;
                  // The folder appears, and the shared watcher handles its event, after this
                  // ENOENT stat but before the root joins that watcher.
                  yield* baseFs.makeDirectory(secondRoot);
                  yield* PubSub.publish(watchEvents, {
                    _tag: "Create",
                    path: path.basename(secondRoot),
                  } satisfies FileSystem.WatchEvent);
                  yield* Effect.yieldNow;
                }
                return result._tag === "Success" ? result.success : yield* result.failure;
              }),
            watch: () => Stream.fromPubSub(watchEvents),
          });

          const workspacePaths = yield* WorkspacePaths.make.pipe(
            Effect.provideService(FileSystem.FileSystem, racingFs),
          );

          // The first missing root installs the watcher on their shared parent.
          yield* workspacePaths.normalizeWorkspaceRoot(firstRoot).pipe(Effect.flip);
          yield* workspacePaths.normalizeWorkspaceRoot(secondRoot).pipe(Effect.result);
          expect(raced).toBe(true);
          expect(yield* workspacePaths.normalizeWorkspaceRoot(secondRoot)).toBe(secondRoot);
        }),
      ),
    );

    it.effect("finds a root that comes back after its parent was busy while it was checked", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const baseFs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const parentDir = yield* makeTempDir();
          const firstRoot = path.join(parentDir, "first-chat-root");
          const secondRoot = path.join(parentDir, "second-chat-root");
          const watchEvents = yield* PubSub.unbounded<FileSystem.WatchEvent>();
          const create = (name: string) =>
            PubSub.publish(watchEvents, {
              _tag: "Create",
              path: name,
            } satisfies FileSystem.WatchEvent).pipe(
              Effect.andThen(Effect.yieldNow),
              Effect.andThen(Effect.yieldNow),
            );
          let secondStats = 0;
          const busyFs = FileSystem.FileSystem.of({
            ...baseFs,
            stat: (filePath) =>
              baseFs.stat(filePath).pipe(
                Effect.onExit(() =>
                  // Its second stat comes after it joined the watcher, before it is remembered.
                  path.resolve(filePath) === secondRoot && ++secondStats === 2
                    ? create("unrelated")
                    : Effect.void,
                ),
              ),
            watch: () => Stream.fromPubSub(watchEvents),
          });
          const workspacePaths = yield* WorkspacePaths.make.pipe(
            Effect.provideService(FileSystem.FileSystem, busyFs),
          );

          yield* workspacePaths.normalizeWorkspaceRoot(firstRoot).pipe(Effect.flip);
          yield* workspacePaths.normalizeWorkspaceRoot(secondRoot).pipe(Effect.flip);
          expect(secondStats).toBe(2);
          yield* baseFs.makeDirectory(secondRoot);
          yield* create("second-chat-root");
          expect(yield* workspacePaths.normalizeWorkspaceRoot(secondRoot)).toBe(secondRoot);
        }),
      ),
    );

    it.effect("finds a root whose parent appeared just before the watcher started", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const baseFs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const topDir = yield* makeTempDir();
          const parentDir = path.join(topDir, "parent");
          const root = path.join(parentDir, "chat-root");
          let raced = false;
          const racingFs = FileSystem.FileSystem.of({
            ...baseFs,
            stat: (filePath) =>
              baseFs.stat(filePath).pipe(
                Effect.tap(() => {
                  if (raced || path.resolve(filePath) !== topDir) return Effect.void;
                  raced = true;
                  return baseFs.makeDirectory(parentDir);
                }),
              ),
            // The top folder reports nothing of what happens inside its new child.
            watch: () => Stream.never,
          });
          const workspacePaths = yield* WorkspacePaths.make.pipe(
            Effect.provideService(FileSystem.FileSystem, racingFs),
          );

          yield* workspacePaths.normalizeWorkspaceRoot(root).pipe(Effect.flip);
          expect(raced).toBe(true);
          yield* baseFs.makeDirectory(root);
          expect(yield* workspacePaths.normalizeWorkspaceRoot(root)).toBe(root);
        }),
      ),
    );

    it.effect("recovers immediately when createIfMissing recreates a cached missing root", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const baseFs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const parentDir = yield* makeTempDir();
          const scratchRoot = path.join(parentDir, "nested", "chat-scratch-2");
          const watchEvents = yield* PubSub.unbounded<FileSystem.WatchEvent>();
          let targetStatCalls = 0;

          const watchedFs = FileSystem.FileSystem.of({
            ...baseFs,
            stat: (filePath) =>
              Effect.suspend(() => {
                if (path.resolve(filePath) === scratchRoot) {
                  targetStatCalls += 1;
                }
                return baseFs.stat(filePath);
              }),
            watch: () => Stream.fromPubSub(watchEvents),
          });

          const workspacePaths = yield* WorkspacePaths.make.pipe(
            Effect.provideService(FileSystem.FileSystem, watchedFs),
          );

          yield* workspacePaths.normalizeWorkspaceRoot(scratchRoot).pipe(Effect.flip);
          const countAfterFirst = targetStatCalls;
          yield* workspacePaths.normalizeWorkspaceRoot(scratchRoot).pipe(Effect.flip);
          expect(targetStatCalls).toBe(countAfterFirst);

          // Creating the directory clears both the root and its missing parent immediately.
          const created = yield* workspacePaths.normalizeWorkspaceRoot(scratchRoot, {
            createIfMissing: true,
          });
          expect(created).toBe(scratchRoot);
          expect(yield* workspacePaths.normalizeWorkspaceRoot(scratchRoot)).toBe(scratchRoot);
        }),
      ),
    );

    it.effect("does not poison the missing cache when createIfMissing races with ENOENT stat", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const baseFs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const parentDir = yield* makeTempDir();
          const scratchRoot = path.join(parentDir, "raced-chat-root");
          const firstStatEntered = yield* Deferred.make<void>();
          const releaseFirstStat = yield* Deferred.make<void>();
          let firstIntercepted = false;

          const racingFs = FileSystem.FileSystem.of({
            ...baseFs,
            stat: (filePath) =>
              Effect.gen(function* () {
                if (!firstIntercepted && path.resolve(filePath) === scratchRoot) {
                  firstIntercepted = true;
                  const result = yield* baseFs.stat(filePath).pipe(Effect.result);
                  yield* Deferred.succeed(firstStatEntered, undefined);
                  yield* Deferred.await(releaseFirstStat);
                  return result._tag === "Success" ? result.success : yield* result.failure;
                }
                return yield* baseFs.stat(filePath);
              }),
            watch: () => Stream.empty,
          });

          const workspacePaths = yield* WorkspacePaths.make.pipe(
            Effect.provideService(FileSystem.FileSystem, racingFs),
          );

          const staleRead = yield* workspacePaths
            .normalizeWorkspaceRoot(scratchRoot)
            .pipe(Effect.flip, Effect.forkChild);
          yield* Deferred.await(firstStatEntered);

          const created = yield* workspacePaths.normalizeWorkspaceRoot(scratchRoot, {
            createIfMissing: true,
          });
          expect(created).toBe(scratchRoot);

          yield* Deferred.succeed(releaseFirstStat, undefined);
          expect(yield* Fiber.join(staleRead)).toBeInstanceOf(
            WorkspacePaths.WorkspaceRootNotExistsError,
          );

          // Subsequent read must see the created directory, never a stale cached ENOENT.
          expect(yield* workspacePaths.normalizeWorkspaceRoot(scratchRoot)).toBe(scratchRoot);
        }),
      ),
    );

    it.effect("does not cache PermissionDenied or transient stat errors as absence", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const baseFs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const existingDir = yield* makeTempDir();
          let mode: "permission-denied" | "transient" | "ok" = "permission-denied";
          let statCalls = 0;

          const flakyFs = FileSystem.FileSystem.of({
            ...baseFs,
            stat: (filePath) =>
              Effect.suspend(() => {
                if (path.resolve(filePath) === existingDir) {
                  statCalls += 1;
                  if (mode === "permission-denied") {
                    return Effect.fail(
                      PlatformError.systemError({
                        _tag: "PermissionDenied",
                        module: "FileSystem",
                        method: "stat",
                        pathOrDescriptor: filePath,
                      }),
                    );
                  }
                  if (mode === "transient") {
                    return Effect.fail(
                      PlatformError.systemError({
                        _tag: "Busy",
                        module: "FileSystem",
                        method: "stat",
                        pathOrDescriptor: filePath,
                      }),
                    );
                  }
                }
                return baseFs.stat(filePath);
              }),
          });

          const workspacePaths = yield* WorkspacePaths.make.pipe(
            Effect.provideService(FileSystem.FileSystem, flakyFs),
          );

          const denied = yield* workspacePaths
            .normalizeWorkspaceRoot(existingDir)
            .pipe(Effect.flip);
          expect(denied).toBeInstanceOf(WorkspacePaths.WorkspaceRootStatFailedError);

          mode = "transient";
          const transient = yield* workspacePaths
            .normalizeWorkspaceRoot(existingDir)
            .pipe(Effect.flip);
          expect(transient).toBeInstanceOf(WorkspacePaths.WorkspaceRootStatFailedError);

          mode = "ok";
          expect(yield* workspacePaths.normalizeWorkspaceRoot(existingDir)).toBe(existingDir);
          expect(statCalls).toBe(3);
        }),
      ),
    );

    it.effect("falls back to bounded TTL recovery when watching is unavailable", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const baseFs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const parentDir = yield* makeTempDir();
          const scratchRoot = path.join(parentDir, "unwatched-chat-root");
          let targetStatCalls = 0;

          const unwatchedFs = FileSystem.FileSystem.of({
            ...baseFs,
            stat: (filePath) =>
              Effect.suspend(() => {
                if (path.resolve(filePath) === scratchRoot) {
                  targetStatCalls += 1;
                }
                return baseFs.stat(filePath);
              }),
            watch: () => Stream.empty,
          });

          const workspacePaths = yield* WorkspacePaths.make.pipe(
            Effect.provideService(FileSystem.FileSystem, unwatchedFs),
          );

          for (let attempt = 0; attempt < 5; attempt += 1) {
            yield* workspacePaths.normalizeWorkspaceRoot(scratchRoot).pipe(Effect.flip);
          }
          expect(targetStatCalls).toBe(1);

          yield* baseFs.makeDirectory(scratchRoot, { recursive: true });
          yield* TestClock.adjust(Duration.seconds(16));
          expect(yield* workspacePaths.normalizeWorkspaceRoot(scratchRoot)).toBe(scratchRoot);
          expect(targetStatCalls).toBe(2);
        }),
      ).pipe(Effect.provide(TestClock.layer())),
    );

    // Linux reports the removal of the watched folder under that folder's own name, and nothing
    // when a folder further up is moved away or a drive is mounted over it.
    it.effect.each(["reported", "silent"])(
      "finds a root again whose watched parent was replaced (%s)",
      (removal) =>
        Effect.scoped(
          Effect.gen(function* () {
            const baseFs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const parentDir = path.join(yield* makeTempDir(), "repository");
            const root = path.join(parentDir, "worktree");
            yield* baseFs.makeDirectory(parentDir);
            const watchEvents = yield* Queue.unbounded<FileSystem.WatchEvent>();
            const watcherEnded = yield* Deferred.make<void>();
            const workspacePaths = yield* WorkspacePaths.make.pipe(
              Effect.provideService(
                FileSystem.FileSystem,
                FileSystem.FileSystem.of({
                  ...baseFs,
                  watch: () =>
                    Stream.fromQueue(watchEvents).pipe(
                      Stream.ensuring(Deferred.succeed(watcherEnded, undefined)),
                    ),
                }),
              ),
            );
            yield* workspacePaths.normalizeWorkspaceRoot(root).pipe(Effect.flip);
            expect(yield* workspacePaths.getKnownMissingWorkspaceRoot!(root)).toBe(root);

            yield* baseFs.remove(parentDir, { recursive: true });
            if (removal === "reported") {
              yield* Queue.offer(watchEvents, { _tag: "Remove", path: "repository" });
              yield* Deferred.await(watcherEnded);
            }
            yield* baseFs.makeDirectory(root, { recursive: true });
            if (removal === "silent") yield* TestClock.adjust(Duration.minutes(1));

            expect(yield* workspacePaths.normalizeWorkspaceRoot(root)).toBe(root);
          }),
        ).pipe(Effect.provide(TestClock.layer())),
    );

    it.effect("coalesces concurrent ENOENT validations and bounds active ancestor watchers", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const baseFs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const baseDir = yield* makeTempDir();
          const watchEvents = yield* PubSub.unbounded<FileSystem.WatchEvent>();
          let activeWatchers = 0;
          let peakWatchers = 0;
          let coalescedStatCalls = 0;
          const firstStatEntered = yield* Deferred.make<void>();
          const releaseFirstStat = yield* Deferred.make<void>();
          const coalescedPath = path.join(baseDir, "parent-0", "missing");
          yield* baseFs.makeDirectory(path.join(baseDir, "parent-0"), { recursive: true });

          const watchedFs = FileSystem.FileSystem.of({
            ...baseFs,
            stat: (filePath) =>
              Effect.gen(function* () {
                if (path.resolve(filePath) === coalescedPath) {
                  coalescedStatCalls += 1;
                  if (coalescedStatCalls === 1) {
                    yield* Deferred.succeed(firstStatEntered, undefined);
                    yield* Deferred.await(releaseFirstStat);
                  }
                }
                return yield* baseFs.stat(filePath);
              }),
            watch: () =>
              Stream.unwrap(
                Effect.acquireRelease(
                  Effect.sync(() => {
                    activeWatchers += 1;
                    peakWatchers = Math.max(peakWatchers, activeWatchers);
                  }),
                  () =>
                    Effect.sync(() => {
                      activeWatchers -= 1;
                    }),
                ).pipe(Effect.as(Stream.fromPubSub(watchEvents))),
              ),
          });

          const workspacePaths = yield* WorkspacePaths.make.pipe(
            Effect.provideService(FileSystem.FileSystem, watchedFs),
          );

          // 5 concurrent callers for the same missing root share one ENOENT validation.
          const first = yield* workspacePaths
            .normalizeWorkspaceRoot(coalescedPath)
            .pipe(Effect.flip, Effect.forkChild);
          yield* Deferred.await(firstStatEntered);
          const others = yield* Effect.forEach([1, 2, 3, 4], () =>
            workspacePaths
              .normalizeWorkspaceRoot(coalescedPath)
              .pipe(Effect.flip, Effect.forkChild),
          );
          yield* Effect.yieldNow;
          yield* Deferred.succeed(releaseFirstStat, undefined);
          for (const fiber of [first, ...others]) {
            expect(yield* Fiber.join(fiber)).toBeInstanceOf(
              WorkspacePaths.WorkspaceRootNotExistsError,
            );
          }
          expect(coalescedStatCalls).toBeLessThanOrEqual(2);

          // Exceeding the watcher limit stays bounded (<= 32 active watchers) without failing.
          for (let index = 1; index <= 40; index += 1) {
            const parent = path.join(baseDir, `parent-${index}`);
            yield* baseFs.makeDirectory(parent, { recursive: true });
            yield* workspacePaths
              .normalizeWorkspaceRoot(path.join(parent, "missing"))
              .pipe(Effect.flip);
          }
          expect(peakWatchers).toBeLessThanOrEqual(32);
        }),
      ),
    );
  });

  describe("resolveRelativePathWithinRoot", () => {
    it.effect("resolves relative paths inside the workspace root", () =>
      Effect.gen(function* () {
        const workspacePaths = yield* WorkspacePaths.WorkspacePaths;
        const cwd = yield* makeTempDir();
        const path = yield* Path.Path;

        const resolved = yield* workspacePaths.resolveRelativePathWithinRoot({
          workspaceRoot: cwd,
          relativePath: "plans/effect-rpc.md",
        });

        expect(resolved).toEqual({
          absolutePath: path.join(cwd, "plans/effect-rpc.md"),
          relativePath: "plans/effect-rpc.md",
        });
      }),
    );

    it.effect("keeps a space at the end of a name that has one on disk", () =>
      Effect.gen(function* () {
        const workspacePaths = yield* WorkspacePaths.WorkspacePaths;
        const cwd = yield* makeTempDir();
        yield* writeTextFile(cwd, "notes.txt");
        yield* writeTextFile(cwd, "notes.txt ");
        yield* writeTextFile(cwd, " first/a.txt");
        const resolve = (relativePath: string) =>
          workspacePaths
            .resolveRelativePathWithinRoot({ workspaceRoot: cwd, relativePath })
            .pipe(Effect.map((resolved) => resolved.relativePath));

        expect(yield* resolve("notes.txt ")).toBe("notes.txt ");
        expect(yield* resolve(" first/a.txt")).toBe(" first/a.txt");
        // As an agent may write it.
        expect(yield* resolve(" notes.txt\n")).toBe("notes.txt");
      }),
    );

    it.effect("rejects paths that escape the workspace root", () =>
      Effect.gen(function* () {
        const workspacePaths = yield* WorkspacePaths.WorkspacePaths;
        const cwd = yield* makeTempDir();

        const error = yield* workspacePaths
          .resolveRelativePathWithinRoot({
            workspaceRoot: cwd,
            relativePath: "../escape.md",
          })
          .pipe(Effect.flip);

        expect(error.message).toContain(
          "Workspace file path must be relative to the project root: ../escape.md",
        );
      }),
    );
  });
});
