// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "./config.ts";
import * as Settings from "./serverSettings.ts";
import { readStorageUse } from "./storageUse.ts";

const KB = 1024;

it.effect("sizes the chats at once and each kind of folder when asked", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const elsewhere = yield* fs.makeTempDirectoryScoped({ prefix: "storage-use-elsewhere-" });
    // Somebody short of space moves a folder to another disk and leaves a link in its place.
    const link = path.join(yield* fs.makeTempDirectoryScoped({ prefix: "storage-link-" }), "moved");
    yield* fs.symlink(elsewhere, link);
    yield* Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const write = Effect.fnUntraced(function* (file: string, size: number) {
        yield* fs.makeDirectory(path.dirname(file), { recursive: true });
        // Random bytes, since a disk that compresses gives zeros no room.
        yield* fs.writeFile(file, NodeCrypto.randomBytes(size));
      });
      yield* write(config.dbPath, 40 * KB);
      yield* write(path.join(config.stateDir, "search-index-v1.sqlite"), 8 * KB);
      yield* write(path.join(config.stateDir, "settings.json"), 500);
      yield* write(path.join(config.worktreesDir, "shop", "fix", "app.bin"), 256 * KB);
      yield* write(path.join(elsewhere, "shop", "old", "app.bin"), 256 * KB);
      yield* write(path.join(config.attachmentsDir, "photo.png"), 128 * KB);
      yield* write(path.join(config.baseDir, "caches", "list.bin"), 192 * KB);

      const quick = yield* readStorageUse({ measure: false });
      expect(quick.freeBytes).toBeGreaterThan(0);
      expect(quick.totalBytes).toBeGreaterThanOrEqual(quick.freeBytes!);
      expect(quick.parts).toEqual([{ name: "Chats", bytes: 48 * KB }]);

      const { parts } = yield* readStorageUse({ measure: true });
      const size = (name: string) => parts.find((part) => part.name === name)?.bytes ?? -1;
      expect(parts.map((part) => part.name)).toEqual([
        "Chats",
        "Worktrees",
        "Files in chats",
        "Logs and browser captures",
        "Everything else",
      ]);
      // Folders themselves take a little too.
      expect(Math.round(size("Worktrees") / (256 * KB))).toBe(2);
      expect(Math.round(size("Files in chats") / (128 * KB))).toBe(1);
      expect(size("Logs and browser captures")).toBeLessThan(128 * KB);
      expect(Math.round(size("Everything else") / (192 * KB))).toBe(1);
    }).pipe(
      Effect.provide(
        Settings.layerTest({ previousWorktreesDirectories: [link] }).pipe(
          Layer.merge(ServerConfig.layerTest(process.cwd(), { prefix: "storage-use-" })),
        ),
      ),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32" || process.getuid?.() === 0)(
  "does not present a partial folder scan as all the space worktrees use",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* ServerConfig.ServerConfig;
      const hidden = path.join(config.worktreesDir, "offline");
      yield* fs.makeDirectory(hidden, { recursive: true });
      yield* fs.writeFile(path.join(hidden, "data"), NodeCrypto.randomBytes(128 * KB));
      yield* fs.writeFile(
        path.join(config.worktreesDir, "visible"),
        NodeCrypto.randomBytes(64 * KB),
      );
      yield* fs.chmod(hidden, 0);
      try {
        const { parts } = yield* readStorageUse({ measure: true });
        expect(parts.find(({ name }) => name === "Worktrees")?.bytes).toBeNull();
      } finally {
        yield* fs.chmod(hidden, 0o700);
      }
    }).pipe(
      Effect.provide(
        Settings.layerTest({}).pipe(
          Layer.merge(ServerConfig.layerTest(process.cwd(), { prefix: "storage-partial-" })),
        ),
      ),
      Effect.scoped,
      Effect.provide(NodeServices.layer),
    ),
);

it.effect("counts relocated folders once and ignores a previous worktree path that is gone", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const disk = yield* fs.makeTempDirectoryScoped({ prefix: "storage-moved-" });
    const moved = path.join(disk, "current");
    const alias = path.join(disk, "alias");
    const captures = path.join(disk, "captures");
    yield* fs.makeDirectory(moved);
    yield* fs.makeDirectory(captures);
    yield* fs.writeFile(path.join(moved, "work"), NodeCrypto.randomBytes(256 * KB));
    yield* fs.writeFile(path.join(captures, "capture"), NodeCrypto.randomBytes(256 * KB));
    yield* fs.symlink(moved, alias);
    yield* Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      yield* fs.makeDirectory(config.stateDir, { recursive: true });
      yield* fs.makeDirectory(config.worktreesDir, { recursive: true });
      yield* fs.symlink(captures, config.browserArtifactsDir);
      const { parts } = yield* readStorageUse({ measure: true });
      for (const name of ["Worktrees", "Logs and browser captures"]) {
        const bytes = parts.find((part) => part.name === name)?.bytes;
        expect.soft(bytes, name).toBeGreaterThanOrEqual(256 * KB);
        expect.soft(bytes, name).toBeLessThan(512 * KB);
      }
    }).pipe(
      Effect.provide(
        Settings.layerTest({
          worktreesDirectory: moved,
          previousWorktreesDirectories: [alias, path.join(disk, "gone")],
        }).pipe(Layer.merge(ServerConfig.layerTest(process.cwd(), { prefix: "storage-links-" }))),
      ),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
