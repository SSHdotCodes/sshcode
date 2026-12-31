// @effect-diagnostics nodeBuiltinImport:off - Effect's watch hands on every event of the folder.
import * as NodeFS from "node:fs";

import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

type OpenWatchFiles = (
  directory: string,
  names: ReadonlyArray<string>,
) => Effect.Effect<
  Stream.Stream<string, PlatformError.PlatformError>,
  PlatformError.PlatformError,
  Scope.Scope
>;

const openWatchNode: OpenWatchFiles = (directory, names) =>
  Effect.gen(function* () {
    const queue = yield* Queue.unbounded<string, Cause.Done | PlatformError.PlatformError>();
    const failure = (cause: unknown) =>
      PlatformError.systemError({
        module: "FileSystem",
        _tag: "Unknown",
        method: "watch",
        pathOrDescriptor: directory,
        cause,
      });
    yield* Effect.acquireRelease(
      Effect.try({
        try: () => {
          const watcher = NodeFS.watch(directory, (_event, name) => {
            if (name !== null && names.includes(name)) Queue.offerUnsafe(queue, name);
          });
          watcher.on("error", (cause) => Queue.failCauseUnsafe(queue, Cause.fail(failure(cause))));
          watcher.on("close", () => Queue.endUnsafe(queue));
          return watcher;
        },
        catch: failure,
      }),
      (watcher) => Effect.sync(() => watcher.close()),
    );
    return Stream.fromQueue(queue);
  });

/** How `watchFiles` hears of changes; tests report their own. */
export const FileWatch = Context.Reference<OpenWatchFiles>("t3/watchFiles/FileWatch", {
  defaultValue: () => openWatchNode,
});

/**
 * Attach a directory watch eagerly in the caller's scope before returning the stream of matching
 * filenames, so edits right after startup cannot race watch registration.
 */
export const openWatchFiles: OpenWatchFiles = (directory, names) =>
  Effect.flatMap(FileWatch, (open) => open(directory, names));

/**
 * The name of each of `names` in `directory` as it is written, replaced or removed.
 *
 * Use this, not `FileSystem.watch`, for a file in the state folder. SQLite's files lie there too,
 * and Linux reports every page written to them: thousands a second while a checkpoint or the
 * search index runs, each of which cost 4 KB of garbage per watch before it was thrown away.
 */
export const watchFiles = (
  directory: string,
  names: ReadonlyArray<string>,
): Stream.Stream<string, PlatformError.PlatformError> =>
  Stream.unwrap(openWatchFiles(directory, names));
