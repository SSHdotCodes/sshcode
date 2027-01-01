import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { installDesktopEntry } from "./DesktopLinuxUrlHandler.ts";
import * as DesktopPreReadyFileSystem from "./DesktopPreReadyFileSystem.ts";
import * as DesktopUserData from "./DesktopUserData.ts";

// Development is the profile that still inspects the disk (for its legacy folder).
const resolveDevelopmentUserData = (appDataDirectory: string) =>
  DesktopUserData.resolveUserDataPath({
    appDataDirectory,
    isDevelopment: true,
    platform: "win32",
  }).pipe(Effect.provide(DesktopPreReadyFileSystem.layer));

it.layer(NodeServices.layer)("DesktopPreReadyFileSystem", (it) => {
  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "publishes the portal entry synchronously and preserves a relative link to it",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "portal-entry-" });
        const link = path.join(root, "linked.desktop");
        const target = path.join(root, "current.desktop");
        yield* fs.writeFileString(target, "previous");
        yield* fs.symlink("current.desktop", link);
        // oxlint-disable-next-line t3code/no-manual-effect-runtime-in-tests -- the portal reads the file before Electron is ready.
        Effect.runSync(
          installDesktopEntry(link, "replacement").pipe(
            Effect.provide(DesktopPreReadyFileSystem.layer),
            Effect.provideService(Path.Path, path),
          ),
        );
        assert.equal(yield* fs.readLink(link), "current.desktop");
        assert.equal(yield* fs.readFileString(target), "replacement");
        assert.sameMembers(yield* fs.readDirectory(root), ["current.desktop", "linked.desktop"]);
      }),
  );

  it.effect("clears GPU caches without yielding before Electron is ready", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "sshcode-sync-gpu-" });
      yield* fs.makeDirectory(path.join(root, "GPUCache"));
      yield* fs.writeFileString(path.join(root, "GPUCache", "data"), "old shaders");
      // oxlint-disable-next-line t3code/no-manual-effect-runtime-in-tests -- runSync proves cleanup does not yield to Electron startup.
      Effect.runSync(
        DesktopUserData.clearStaleGpuCaches({ userDataPath: root, electronVersion: "44.9.3" }).pipe(
          Effect.provide(DesktopPreReadyFileSystem.layer),
          Effect.provideService(Path.Path, path),
        ),
      );
      assert.isFalse(yield* fs.exists(path.join(root, "GPUCache")));
      assert.equal(
        yield* fs.readFileString(path.join(root, "gpu-cache-electron-version")),
        "44.9.3",
      );
    }),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32" || process.getuid?.() === 0)(
    "fails instead of treating an unreadable profile as missing",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-pre-ready-fs-" });
        yield* fileSystem.chmod(root, 0o000);
        yield* Effect.addFinalizer(() => fileSystem.chmod(root, 0o700).pipe(Effect.orDie));

        const exit = yield* Effect.exit(resolveDevelopmentUserData(root));

        assert.isTrue(Exit.isFailure(exit));
      }),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "applies explicit POSIX file and directory modes",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pre-ready-mode-" });
        const privateDir = path.join(root, "private-profile");
        const privateFile = path.join(privateDir, "Local State");

        yield* Effect.gen(function* () {
          const syncFs = yield* FileSystem.FileSystem;
          yield* syncFs.makeDirectory(privateDir, { recursive: true, mode: 0o700 });
          yield* syncFs.writeFileString(privateFile, "state", { flag: "wx", mode: 0o600 });
        }).pipe(Effect.provide(DesktopPreReadyFileSystem.layer));

        const dirInfo = yield* fs.stat(privateDir);
        const fileInfo = yield* fs.stat(privateFile);
        assert.equal(dirInfo.mode & 0o777, 0o700);
        assert.equal(fileInfo.mode & 0o777, 0o600);
      }),
  );
});
