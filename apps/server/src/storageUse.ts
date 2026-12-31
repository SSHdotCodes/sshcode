// @effect-diagnostics nodeBuiltinImport:off -- Disk sizes and allocated blocks have no Effect FileSystem equivalent.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import type { StorageUse } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Stream from "effect/Stream";

import * as ServerConfig from "./config.ts";
import * as Settings from "./serverSettings.ts";
import { managedWorktreesDirectories } from "./worktreesDirectory.ts";

/** Large checkouts hold millions of files. Past this the size is left out, the rest still shows. */
const MEASURE_TIMEOUT = "2 minutes";

const folders = (directory: string) =>
  NodeFSP.readdir(directory, { withFileTypes: true }).then(
    (entries) =>
      entries
        .filter((entry) => entry.isDirectory())
        .map((entry) => NodePath.join(directory, entry.name)),
    () => [],
  );

/** Chats, their steps and the search index: the databases right in the data folder. */
const databaseBytes = async (stateDir: string) => {
  const names = await NodeFSP.readdir(stateDir).catch(() => []);
  const sizes = await Promise.all(
    names
      .filter((name) => /\.sqlite(?:-wal)?$/.test(name))
      .map((name) =>
        NodeFSP.stat(NodePath.join(stateDir, name)).then(
          (stat) => stat.size,
          () => 0,
        ),
      ),
  );
  return sizes.reduce((sum, size) => sum + size, 0);
};

/**
 * What folders take on disk, read by `du` outside this process and behind everybody else's work.
 * Resolve links first. On macOS du counts a directory twice if given two names for it.
 */
const measure = Effect.fn("StorageUse.measure")(function* (paths: ReadonlyArray<string>) {
  if (paths.length === 0) return 0;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const roots = new Set<string>();
      for (const folder of paths) {
        // Previous worktree locations stay in settings after their folders are gone.
        const real = yield* fs.realPath(folder).pipe(
          Effect.catchIf(
            (error) => error.reason._tag === "NotFound",
            () => Effect.succeed(null),
          ),
        );
        if (real === null) continue;
        if (NodePath.dirname(real) === real) return null;
        roots.add(real);
      }
      if (roots.size === 0) return 0;
      const handle = yield* spawner.spawn(
        ChildProcess.make("nice", ["-n", "19", "du", "-cskx", "--", ...roots], {
          stdin: "ignore",
          stderr: "ignore",
        }),
      );
      const output = yield* handle.stdout.pipe(Stream.decodeText(), Stream.mkString);
      // du prints totals even when a directory could not be read. Only its exit code tells.
      if ((yield* handle.exitCode) !== 0) return null;
      const total = /^(\d+)\s/.exec(output.trimEnd().split("\n").at(-1) ?? "");
      return total ? Number(total[1]) * 1024 : null;
    }),
  ).pipe(
    Effect.timeout(MEASURE_TIMEOUT),
    Effect.orElseSucceed(() => null),
  );
});

/**
 * How full the disk with SSHCode's data is and what SSHCode has on it. The folders are only
 * measured when asked for, since reading every worktree keeps a disk busy for a while.
 */
export const readStorageUse = Effect.fn("StorageUse.read")(function* (input: {
  readonly measure: boolean;
}) {
  const config = yield* ServerConfig.ServerConfig;
  const disk = yield* Effect.tryPromise(() => NodeFSP.statfs(config.stateDir)).pipe(
    Effect.orElseSucceed(() => null),
  );
  const chats = yield* Effect.promise(() => databaseBytes(config.stateDir));
  const use: StorageUse = {
    freeBytes: disk === null ? null : disk.bavail * disk.bsize,
    totalBytes: disk === null ? null : disk.blocks * disk.bsize,
    parts: [{ name: "Chats", bytes: chats }],
  };
  if (!input.measure) return use;

  const path = yield* Path.Path;
  const settings = yield* (yield* Settings.ServerSettingsService).getSettings;
  const worktrees = managedWorktreesDirectories(
    settings,
    config.worktreesDir,
    path,
    yield* HostProcess.HomeDirectory,
  );
  const captures = [config.logsDir, config.browserArtifactsDir];
  const known = new Set([config.stateDir, config.attachmentsDir, ...captures, ...worktrees]);
  const [state, base] = yield* Effect.promise(() =>
    Promise.all([folders(config.stateDir), folders(config.baseDir)]),
  );
  const parts = yield* Effect.forEach(
    [
      ["Worktrees", worktrees],
      ["Files in chats", [config.attachmentsDir]],
      ["Logs and browser captures", captures],
      ["Everything else", [...state, ...base].filter((folder) => !known.has(folder))],
    ] as const,
    ([name, paths]) => measure(paths).pipe(Effect.map((bytes) => ({ name, bytes }))),
  );
  return { ...use, parts: [...use.parts, ...parts] };
});
