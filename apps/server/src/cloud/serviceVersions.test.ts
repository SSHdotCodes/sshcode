import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { bootServiceUnitPaths } from "./bootService.ts";
import { writeServiceState } from "../serviceLauncher.ts";
import { SERVICE_LAUNCHER_PROTOCOL, SERVICE_RESTART_PENDING_FILE } from "./serviceProtocol.ts";
import { pruneServiceVersions } from "./serviceVersions.ts";

const makeHome = Effect.fn(function* (versions: ReadonlyArray<string>) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-versions-" });
  const baseDir = path.join(home, ".sshcode");
  const versionsDir = path.join(baseDir, "runtime", "versions");
  for (const version of versions) {
    yield* fs.makeDirectory(path.join(versionsDir, version), { recursive: true });
    yield* fs.writeFileString(path.join(versionsDir, version, "sshcode"), "program");
    yield* fs.writeFileString(path.join(versionsDir, version, ".install-complete"), `${version}\n`);
  }
  const prune = (currentVersion: string, running: ReadonlyArray<string> = []) =>
    pruneServiceVersions({
      baseDir,
      currentVersion,
      processes: Effect.succeed({
        uses: (directory) => running.some((version) => directory.endsWith(`/${version}`)),
      }),
    }).pipe(
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromUnknown({ HOME: home, PATH: `${path.join(home, "tools")}:/none` }),
      ),
    );
  const left = fs.readDirectory(versionsDir).pipe(Effect.map((names) => names.sort()));
  return { fs, path, home, baseDir, versionsDir, prune, left };
});

it.layer(NodeServices.layer)("old versions of a background service", (it) => {
  it.effect("removes what earlier updates left and keeps what something still names", () =>
    Effect.gen(function* () {
      const versions = Array.from({ length: 10 }, (_, index) => `1.${index}.0`);
      const home = yield* makeHome([...versions, "2.0.0-downloaded.1"]);
      const { fs, path } = home;
      const entry = (version: string) => path.join(home.versionsDir, version, "sshcode");
      // The `sshcode` command, a link to it elsewhere on PATH, and the service itself.
      yield* fs.makeDirectory(path.join(home.home, ".local", "bin"), { recursive: true });
      yield* fs.symlink(entry("1.0.0"), path.join(home.home, ".local", "bin", "sshcode"));
      yield* fs.makeDirectory(path.join(home.home, "tools"));
      yield* fs.symlink(entry("1.1.0"), path.join(home.home, "tools", "sshcode"));
      const unit = bootServiceUnitPaths(path, home.home).systemd;
      yield* fs.makeDirectory(path.dirname(unit), { recursive: true });
      yield* fs.writeFileString(unit, `ExecStart=${entry("1.2.0")} __service-launcher\n`);
      yield* fs.writeFileString(
        path.join(home.baseDir, "runtime", SERVICE_RESTART_PENDING_FILE),
        "1.3.0\n",
      );
      yield* Effect.promise(() =>
        writeServiceState(path.join(home.baseDir, "runtime", "service-state.json"), {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.9.0",
          update: { id: "u", fromVersion: "1.4.0", targetVersion: "1.9.0", status: "committed" },
        }),
      );

      yield* home.prune("1.9.0", ["1.5.0"]);

      expect(yield* home.left).toEqual([
        ...versions.filter((version) => !["1.6.0", "1.7.0", "1.8.0"].includes(version)),
        "2.0.0-downloaded.1",
      ]);
    }),
  );

  it.effect("keeps the version before the running one", () =>
    Effect.gen(function* () {
      const home = yield* makeHome(["1.0.0", "1.2.0", "1.10.0", "1.11.0"]);
      yield* home.prune("1.11.0");
      expect(yield* home.left).toEqual(["1.10.0", "1.11.0"]);
    }),
  );

  it.effect("removes nothing when the service cannot be read", () =>
    Effect.gen(function* () {
      const home = yield* makeHome(["1.0.0", "1.1.0", "1.2.0"]);
      const unit = bootServiceUnitPaths(home.path, home.home).systemd;
      yield* home.fs.makeDirectory(unit, { recursive: true });
      yield* Effect.flip(home.prune("1.2.0"));
      expect(yield* home.left).toEqual(["1.0.0", "1.1.0", "1.2.0"]);
    }),
  );
});
