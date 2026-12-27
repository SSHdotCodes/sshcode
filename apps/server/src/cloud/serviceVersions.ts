import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  pruneManagedToolVersions,
  type ManagedToolProcesses,
} from "@t3tools/shared/managedToolRetention";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import { bootServiceUnitPaths } from "./bootService.ts";
import { pinnedRuntimePaths, withoutPinnedRuntimeInstalls } from "./pinnedRuntime.ts";
import {
  compareExactServiceVersions,
  isExactServiceVersion,
  SERVICE_RESTART_PENDING_FILE,
  SERVICE_STATE_FILE,
} from "./serviceProtocol.ts";

/**
 * Removes server versions that earlier updates left behind. Kept are the running one, the newest
 * other one, everything newer than the running one, and each version that a process, the service,
 * its update record or a `sshcode` command on this computer still names. Fails, removing nothing, when
 * the service or its record cannot be read.
 */
export const pruneServiceVersions = Effect.fn("cloud.prune_service_versions")(function* (input: {
  readonly baseDir: string;
  readonly currentVersion: string;
  readonly processes?: Effect.Effect<ManagedToolProcesses | null>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const homeDir = yield* Config.String("HOME");
  const searchPath = yield* Config.String("PATH").pipe(Config.withDefault(""));
  const runtimeDir = path.join(input.baseDir, "runtime");
  const units = bootServiceUnitPaths(path, homeDir);
  const commandDirectories = new Set([
    // Where the install script puts `sshcode`, which a service's PATH may leave out.
    path.join(homeDir, ".local", "bin"),
    ...searchPath.split(":").filter((directory) => path.isAbsolute(directory)),
  ]);
  const inUse = Effect.gen(function* () {
    const texts = yield* Effect.forEach(
      [
        path.join(runtimeDir, SERVICE_STATE_FILE),
        path.join(runtimeDir, SERVICE_RESTART_PENDING_FILE),
        units.systemd,
        units.launchd,
      ],
      (file) =>
        fs.readFileString(file).pipe(
          Effect.catchIf(
            (error) => error.reason._tag === "NotFound",
            () => Effect.succeed(""),
          ),
        ),
    );
    const commands = yield* Effect.forEach(commandDirectories, (directory) =>
      fs.realPath(path.join(directory, "sshcode")).pipe(Effect.option, Effect.map(Option.toArray)),
    );
    return [...texts, ...commands.flat()].join("\n");
  });
  const result = yield* pruneManagedToolVersions({
    toolsDirectory: runtimeDir,
    versionsDirectory: path.dirname(
      pinnedRuntimePaths(path, input.baseDir, input.currentVersion, platform).versionDir,
    ),
    current: input.currentVersion,
    isVersion: isExactServiceVersion,
    compareVersions: compareExactServiceVersions,
    completed: (version) => {
      const paths = pinnedRuntimePaths(path, input.baseDir, version, platform);
      return fs.readFileString(paths.sentinelPath).pipe(
        Effect.map((text) => text.trim() === version),
        Effect.orElseSucceed(() => false),
      );
    },
    leased: (version) =>
      compareExactServiceVersions(version, input.currentVersion) > 0
        ? Effect.succeed(true)
        : Effect.map(inUse, (names) => names.includes(version)),
    ...(input.processes === undefined ? {} : { processes: input.processes }),
  }).pipe(withoutPinnedRuntimeInstalls);
  if (result.candidates.length > 0)
    yield* Effect.logInfo("Removed old versions of the server", {
      count: result.candidates.length,
    });
  return result;
});
