// @effect-diagnostics-next-line nodeBuiltinImport:off - observes the children the launcher spawns with Node built-ins.
import type * as NodeChildProcess from "node:child_process";
import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { assert, it } from "@effect/vitest";
import { SERVER_EXIT_CODE_STATE_DIR_OWNED } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { afterEach, vi } from "vite-plus/test";

import {
  databaseBackupBlocker,
  Launcher,
  PREPARED_TIMEOUT_MS,
  type BackupSpaceProbe,
  readServiceState,
  writeServiceState,
} from "./serviceLauncher.ts";
import {
  compareExactServiceVersions,
  decodeServiceState,
  isExactServiceVersion,
  SERVICE_LAUNCHER_PROTOCOL,
  SERVICE_RESTART_PENDING_FILE,
  SERVICE_STOP_MARKER_FILE,
} from "./cloud/serviceProtocol.ts";

const spawnedChildren = vi.hoisted((): Array<NodeChildProcess.ChildProcess> => []);

const onSpawn = vi.hoisted(() => vi.fn<(child: NodeChildProcess.ChildProcess) => void>());
afterEach(() => {
  onSpawn.mockReset();
});

const slowRm = vi.hoisted(() => ({
  path: undefined as string | undefined,
  started: undefined as (() => void) | undefined,
  wait: undefined as Promise<void> | undefined,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const rm: typeof actual.rm = async (path, options) => {
    if (path === slowRm.path) {
      slowRm.started?.();
      await slowRm.wait;
    }
    return actual.rm(path, options);
  };
  return { ...actual, rm };
});

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeChildProcess>();
  const spawn = (...args: Parameters<typeof actual.spawn>) => {
    const child = actual.spawn(...args);
    spawnedChildren.push(child);
    onSpawn(child);
    return child;
  };
  return { ...actual, spawn: spawn as typeof actual.spawn };
});

// Launches and backup copies share a temp volume. Only disk-pressure cases override these probes.
const ampleSpace = async () => 64 * 1024 ** 3;
const makeLauncher = (...[root, state, options]: ConstructorParameters<typeof Launcher>) =>
  new Launcher(root, state, {
    readStartFreeBytes: options?.readStartFreeBytes ?? ampleSpace,
    backupSpaceProbe: { readFreeBytes: ampleSpace, ...options?.backupSpaceProbe },
  });

// The active child requests its update over real IPC. Advance only the handoff
// delay, once the launcher has accepted the request and armed its timer.
const runUpdate = (launcher: Launcher) =>
  Effect.promise(async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const armed = Promise.withResolvers<number>();
    const schedule = globalThis.setTimeout;
    const timer = vi.spyOn(globalThis, "setTimeout").mockImplementationOnce((...args) => {
      const handle = schedule.apply(globalThis, args);
      armed.resolve(args[1] ?? 0);
      return handle;
    });
    // The final active runtime exits on its own, which the launcher reports as a failure.
    const running = launcher.run().then(
      () => false,
      () => true,
    );
    let advanced = false;
    try {
      assert.equal(await Promise.race([armed.promise, running]), 2_000);
      vi.advanceTimersByTime(1_999);
      assert.equal(vi.getTimerCount(), 1);
      vi.advanceTimersByTime(1);
      advanced = true;
    } finally {
      timer.mockRestore();
      vi.useRealTimers();
      if (!advanced) await launcher.stop("SIGTERM");
    }
    assert.isTrue(await running, "launcher unexpectedly completed");
  });

const writeSparseFile = (filePath: string, size: number) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    yield* fileSystem.writeFileString(filePath, "");
    yield* fileSystem.truncate(filePath, size);
  });

it("accepts only exact semantic versions", () => {
  for (const version of ["0.0.0", "1.2.3", "1.2.3-alpha.1", "1.2.3-0", "1.2.3+001"]) {
    assert.isTrue(isExactServiceVersion(version), version);
  }
  for (const version of ["latest", "01.2.3", "1.2.3-01", "1.2.3-alpha..1", "1.2.3+."]) {
    assert.isFalse(isExactServiceVersion(version), version);
  }
});

it("orders exact semantic versions without treating build metadata as precedence", () => {
  assert.equal(compareExactServiceVersions("1.2.3", "1.2.3"), 0);
  assert.equal(compareExactServiceVersions("1.2.4", "1.2.3"), 1);
  assert.equal(compareExactServiceVersions("2.0.0-alpha.1", "2.0.0-alpha.2"), -1);
  assert.equal(compareExactServiceVersions("2.0.0-alpha.2", "2.0.0-alpha.beta"), -1);
  assert.equal(compareExactServiceVersions("2.0.0-alpha-beta", "2.0.0-alpha-alpha"), 1);
  assert.equal(compareExactServiceVersions("2.0.0", "2.0.0-rc.1"), 1);
  assert.equal(compareExactServiceVersions("2.0.0+one", "2.0.0+two"), 0);
});

it("rejects contradictory service state", () => {
  assert.isUndefined(
    decodeServiceState({
      protocol: SERVICE_LAUNCHER_PROTOCOL,
      activeVersion: "0.0.31",
      update: {
        id: "update-1",
        fromVersion: "0.0.30",
        targetVersion: "0.0.32",
        dbPath: "/tmp/state.sqlite",
        status: "pending",
      },
    }),
  );

  assert.isUndefined(
    decodeServiceState({
      protocol: SERVICE_LAUNCHER_PROTOCOL,
      activeVersion: "1.0.0",
      update: {
        id: "update-3",
        fromVersion: "1.0.0",
        targetVersion: "1.1.0",
        status: "pending",
      },
    }),
  );

  assert.isUndefined(
    decodeServiceState({
      protocol: SERVICE_LAUNCHER_PROTOCOL,
      activeVersion: "1.0.0",
      update: {
        id: "update-2",
        fromVersion: "1.0.0",
        targetVersion: "0.9.0",
        dbPath: "/tmp/state.sqlite",
        status: "pending",
      },
    }),
  );
});

// A pinned runtime is an executable at <versionDir>/t3. The tests stand one up
// as a Node shebang script so the launcher spawns it the way it spawns the
// real single-executable, IPC channel included.
const writeFakeRuntime = (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  versionDir: string,
  childSource: string,
) =>
  Effect.gen(function* () {
    const entryPath = path.join(versionDir, "sshcode");
    yield* fs.makeDirectory(versionDir, { recursive: true });
    yield* fs.writeFileString(entryPath, `#!${process.execPath}\n${childSource}`);
    yield* fs.chmod(entryPath, 0o755);
    yield* fs.writeFileString(
      path.join(versionDir, ".install-complete"),
      `${path.basename(versionDir)}\n`,
    );
    return entryPath;
  });

it.layer(NodeServices.layer)("service state persistence", (it) => {
  it.effect("durably replaces and strictly reads one state document", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-launcher-test-" });
      const statePath = path.join(root, "runtime", "service-state.json");
      const state = {
        protocol: SERVICE_LAUNCHER_PROTOCOL,
        activeVersion: "0.0.31",
      } as const;

      yield* Effect.promise(() => writeServiceState(statePath, state));
      assert.deepEqual(yield* Effect.promise(() => readServiceState(statePath)), state);
    }),
  );

  it.effect(
    "a fresh launcher clears an earlier stop and a restart deferred by sshcode update",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-launcher-restart-" });
        const statePath = path.join(root, "runtime", "service-state.json");
        const restartPending = path.join(root, "runtime", SERVICE_RESTART_PENDING_FILE);
        yield* writeFakeRuntime(
          fs,
          path,
          path.join(root, "runtime", "versions", "1.0.0"),
          "setInterval(() => {}, 1_000);\n",
        );
        yield* Effect.promise(() =>
          writeServiceState(statePath, {
            protocol: SERVICE_LAUNCHER_PROTOCOL,
            activeVersion: "1.0.0",
          }),
        );
        const stopMarker = path.join(root, "runtime", SERVICE_STOP_MARKER_FILE);
        const run = () =>
          Effect.gen(function* () {
            const launcher = makeLauncher(
              root,
              yield* Effect.promise(() => readServiceState(statePath)),
            );
            // Left by the stop before this start.
            yield* fs.writeFileString(stopMarker, "");
            const running = launcher.run();
            assert.isFalse(yield* fs.exists(stopMarker));
            yield* Effect.promise(() => launcher.stop("SIGTERM"));
            yield* Effect.promise(() => running);
          });

        // A launcher that is still the old version leaves a marker that waits
        // for a newer one.
        yield* fs.writeFileString(restartPending, "1.0.1\n");
        yield* run();
        assert.isTrue(yield* fs.exists(restartPending));

        // Whoever restarted the service, the launcher now runs what the unit
        // names, so the deferred-restart marker is gone.
        yield* fs.writeFileString(restartPending, "1.0.0\n");
        yield* run();
        assert.isFalse(yield* fs.exists(restartPending));
      }),
  );

  it.effect("stays idle instead of exiting when another server owns the SSHCode home", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-refused-" });
      const statePath = path.join(root, "runtime", "service-state.json");
      yield* writeFakeRuntime(
        fs,
        path,
        path.join(root, "runtime", "versions", "1.0.0"),
        `process.exit(${SERVER_EXIT_CODE_STATE_DIR_OWNED});\n`,
      );
      yield* Effect.promise(() =>
        writeServiceState(statePath, {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.0.0",
        }),
      );
      const refused = Promise.withResolvers<void>();
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
            if (String(chunk).includes("owns this SSHCode home")) refused.resolve();
            return true;
          }),
        ),
        (spy) => Effect.sync(() => spy.mockRestore()),
      );
      const launcher = makeLauncher(root, yield* Effect.promise(() => readServiceState(statePath)));
      let completed = false;
      const running = launcher.run().finally(() => {
        completed = true;
      });
      yield* Effect.promise(() => refused.promise);
      assert.isFalse(completed);
      yield* Effect.promise(() => launcher.stop("SIGTERM"));
      yield* Effect.promise(() => running);
    }),
  );

  it.effect("starts by itself once the other server has left the SSHCode home", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-takeover-" });
      const statePath = path.join(root, "runtime", "service-state.json");
      const lockPath = path.join(root, "userdata", "server-owner.sqlite");
      yield* fs.makeDirectory(path.dirname(lockPath), { recursive: true });
      yield* writeFakeRuntime(
        fs,
        path,
        path.join(root, "runtime", "versions", "1.0.0"),
        `
const { DatabaseSync } = require("node:sqlite");
const owner = new DatabaseSync(${JSON.stringify(lockPath)});
try {
  owner.exec("PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE;");
} catch {
  process.exit(${SERVER_EXIT_CODE_STATE_DIR_OWNED});
}
process.send("locked");
process.on("disconnect", () => owner.close());
`,
      );
      yield* Effect.promise(() =>
        writeServiceState(statePath, {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.0.0",
        }),
      );
      const database = Effect.acquireRelease(
        Effect.sync(() => new NodeSqlite.DatabaseSync(lockPath)),
        (db) =>
          Effect.sync(() => {
            if (db.isOpen) db.close();
          }),
      );
      const own = (db: NodeSqlite.DatabaseSync) =>
        db.exec("PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE;");
      const other = yield* database;
      own(other);
      const refused = Promise.withResolvers<void>();
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          vi.useFakeTimers({
            toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"],
          });
          return vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
            if (String(chunk).includes("owns this SSHCode home")) refused.resolve();
            return true;
          });
        }),
        (spy) =>
          Effect.sync(() => {
            spy.mockRestore();
            vi.useRealTimers();
          }),
      );
      const spawnedBefore = spawnedChildren.length;
      const launcher = makeLauncher(root, yield* Effect.promise(() => readServiceState(statePath)));
      const running = launcher.run();
      yield* Effect.addFinalizer(() =>
        Effect.promise(async () => {
          await launcher.stop("SIGTERM");
          await running;
        }),
      );
      yield* Effect.promise(() => refused.promise);
      const pass = (milliseconds: number) =>
        Effect.promise(() => vi.advanceTimersByTimeAsync(milliseconds));

      // While the other server runs, nothing is started.
      yield* pass(10 * 60_000);
      // It leaves for a moment, as the desktop app does when it updates itself.
      other.close();
      yield* pass(60_000);
      const updated = yield* database;
      own(updated);
      yield* pass(10 * 60_000);
      assert.equal(spawnedChildren.length, spawnedBefore + 1);

      // A probe before the child owns the database can take the lock itself.
      const owner = Promise.withResolvers<unknown>();
      onSpawn.mockImplementationOnce((child) => {
        child.once("message", owner.resolve);
        child.once("exit", owner.resolve);
      });
      updated.close();
      yield* pass(2 * 60_000);
      assert.equal(yield* Effect.promise(() => owner.promise), "locked");
      assert.equal(spawnedChildren.length, spawnedBefore + 2);
      const probe = yield* database;
      assert.throws(() => own(probe), /locked/);
    }),
  );

  it.effect("waits for free disk space instead of starting or restarting a server", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-disk-" });
      const statePath = path.join(root, "runtime", "service-state.json");
      yield* writeFakeRuntime(
        fs,
        path,
        path.join(root, "runtime", "versions", "1.0.0"),
        "setInterval(() => {}, 1_000);\n",
      );
      yield* Effect.promise(() =>
        writeServiceState(statePath, {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.0.0",
        }),
      );
      let freeBytes = 3.5 * 1024 ** 2;
      let waits = 0;
      let log = "";
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          vi.useFakeTimers({
            toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"],
          });
          return vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
            if (String(chunk).includes("Waiting for free space")) waits += 1;
            log += String(chunk);
            return true;
          });
        }),
        (spy) =>
          Effect.sync(() => {
            spy.mockRestore();
            vi.useRealTimers();
          }),
      );
      const spawnedBefore = spawnedChildren.length;
      const launcher = makeLauncher(
        root,
        yield* Effect.promise(() => readServiceState(statePath)),
        {
          readStartFreeBytes: async () => freeBytes,
        },
      );
      let completed = false;
      const running = launcher.run().finally(() => {
        completed = true;
      });

      // Startup on a full disk waits rather than spawning a server that would crash.
      yield* Effect.promise(() => vi.waitFor(() => assert.equal(waits, 1)));
      assert.include(
        log,
        "needs at least 64 MB of free disk space to start, and only 3 MB is free",
      );
      assert.equal(spawnedChildren.length, spawnedBefore);
      yield* Effect.promise(() => vi.advanceTimersByTimeAsync(30_000));
      assert.equal(spawnedChildren.length, spawnedBefore);

      freeBytes = 1024 ** 3;
      yield* Effect.promise(() => vi.advanceTimersByTimeAsync(30_000));
      yield* Effect.promise(() =>
        vi.waitFor(() => assert.equal(spawnedChildren.length, spawnedBefore + 1)),
      );

      // A server that dies while the disk is full is not treated as a fatal crash.
      freeBytes = 1024;
      spawnedChildren.at(-1)!.kill("SIGKILL");
      yield* Effect.promise(() => vi.waitFor(() => assert.equal(waits, 2)));
      assert.isFalse(completed);
      freeBytes = 1024 ** 3;
      yield* Effect.promise(() => vi.advanceTimersByTimeAsync(30_000));
      yield* Effect.promise(() =>
        vi.waitFor(() => assert.equal(spawnedChildren.length, spawnedBefore + 2)),
      );

      yield* Effect.promise(() => launcher.stop("SIGTERM"));
      yield* Effect.promise(() => running);
    }),
  );

  // Putting the old database back is what frees the space: waiting for somebody to
  // free it would leave this computer unreachable after its own update.
  it.effect("rolls back a trial that filled the disk without waiting for free space", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-trial-full-" });
      const statePath = path.join(root, "runtime", "service-state.json");
      const databasePath = path.join(root, "userdata", "state.sqlite");
      yield* fs.makeDirectory(path.dirname(databasePath), { recursive: true });
      yield* fs.writeFileString(databasePath, "before trial");
      const childSource = `
import { writeFileSync } from "node:fs";
const context = JSON.parse(process.env.T3_SERVICE_LAUNCHER_CONTEXT);
if (context.update?.status === "pending") {
  writeFileSync(context.update.dbPath + "-wal", "x".repeat(100_000));
  process.exit(1);
}
process.exit(0);
`;
      for (const version of ["1.0.0", "1.1.0"]) {
        yield* writeFakeRuntime(
          fs,
          path,
          path.join(root, "runtime", "versions", version),
          childSource,
        );
      }
      const pending = {
        protocol: SERVICE_LAUNCHER_PROTOCOL,
        activeVersion: "1.0.0",
        update: {
          id: "update-1",
          fromVersion: "1.0.0",
          targetVersion: "1.1.0",
          dbPath: databasePath,
          status: "pending",
        },
      } as const;
      yield* Effect.promise(() => writeServiceState(statePath, pending));
      const waited = Promise.withResolvers<"waits">();
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
            if (String(chunk).includes("Waiting for free space")) waited.resolve("waits");
            return true;
          }),
        ),
        (spy) => Effect.sync(() => spy.mockRestore()),
      );
      const { statSync } = yield* Effect.promise(() => import("node:fs"));
      const launcher = makeLauncher(root, pending, {
        // What the trial wrote is what fills the disk.
        readStartFreeBytes: async () =>
          (statSync(`${databasePath}-wal`, { throwIfNoEntry: false })?.size ?? 0) > 0
            ? 1024
            : 1024 ** 3,
      });
      const running = launcher.run().then(
        () => "ended" as const,
        () => "ended" as const,
      );
      // The run ends once the old version, back in place, exits on its own.
      const outcome = yield* Effect.promise(() => Promise.race([running, waited.promise]));
      if (outcome === "waits") yield* Effect.promise(() => launcher.stop("SIGTERM"));

      assert.equal(outcome, "ended");
      const state = yield* Effect.promise(() => readServiceState(statePath));
      assert.equal(state.update?.status, "rolled-back");
      assert.equal(yield* fs.readFileString(databasePath), "before trial");
    }),
  );

  it.effect("tries a rollback again once there is space when a full disk stopped it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-rollback-full-" });
      const statePath = path.join(root, "runtime", "service-state.json");
      const databasePath = path.join(root, "userdata", "state.sqlite");
      yield* fs.makeDirectory(path.dirname(databasePath), { recursive: true });
      yield* fs.writeFileString(databasePath, "before trial");
      const childSource = `
import { chmodSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
const context = JSON.parse(process.env.T3_SERVICE_LAUNCHER_CONTEXT);
if (context.update?.status !== "pending") process.exit(0);
writeFileSync(context.update.dbPath, "after trial");
// A Mac clones the backup over the file, for which the folder has to be writable.
chmodSync(context.update.dbPath, 0o400);
chmodSync(dirname(context.update.dbPath), 0o500);
process.exit(1);
`;
      for (const version of ["1.0.0", "1.1.0"]) {
        yield* writeFakeRuntime(
          fs,
          path,
          path.join(root, "runtime", "versions", version),
          childSource,
        );
      }
      const pending = {
        protocol: SERVICE_LAUNCHER_PROTOCOL,
        activeVersion: "1.0.0",
        update: {
          id: "update-1",
          fromVersion: "1.0.0",
          targetVersion: "1.1.0",
          dbPath: databasePath,
          status: "pending",
        },
      } as const;
      yield* Effect.promise(() => writeServiceState(statePath, pending));
      const waits = Promise.withResolvers<void>();
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          vi.useFakeTimers({
            toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"],
          });
          return vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
            if (String(chunk).includes("Waiting for free space")) waits.resolve();
            return true;
          });
        }),
        (spy) =>
          Effect.sync(() => {
            spy.mockRestore();
            vi.useRealTimers();
          }),
      );
      const { statSync } = yield* Effect.promise(() => import("node:fs"));
      const launcher = makeLauncher(root, pending, {
        // The trial leaves a database that cannot be written, as on a full disk.
        readStartFreeBytes: async () =>
          (statSync(databasePath).mode & 0o200) === 0 ? 1024 : 1024 ** 3,
      });
      const running = launcher.run().then(
        () => "ended",
        () => "ended",
      );
      assert.isUndefined(
        yield* Effect.promise(() => Promise.race([waits.promise, running])),
        "it waits instead of ending",
      );
      assert.equal(
        (yield* Effect.promise(() => readServiceState(statePath))).update?.status,
        "pending",
      );

      yield* fs.chmod(path.dirname(databasePath), 0o700);
      yield* fs.chmod(databasePath, 0o600);
      yield* Effect.promise(() => vi.advanceTimersByTimeAsync(30_000));
      yield* Effect.promise(() => running);
      const state = yield* Effect.promise(() => readServiceState(statePath));
      assert.equal(state.update?.status, "rolled-back");
      assert.equal(yield* fs.readFileString(databasePath), "before trial");
    }),
  );

  it.effect("serializes shutdown with launcher recovery", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-launcher-stop-" });
      const statePath = path.join(root, "runtime", "service-state.json");
      yield* writeFakeRuntime(
        fs,
        path,
        path.join(root, "runtime", "versions", "1.0.0"),
        "setInterval(() => {}, 1_000);\n",
      );
      yield* Effect.promise(() =>
        writeServiceState(statePath, {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.0.0",
        }),
      );

      const launcher = makeLauncher(root, yield* Effect.promise(() => readServiceState(statePath)));
      const running = launcher.run();
      const stopping = launcher.stop("SIGTERM");
      // An explicit stop leaves the marker that tells a child shutting down
      // mid-update that no replacement server is coming. It is present as
      // soon as stop() returns its promise, before queued transitions run, and
      // stays: starting up only removes the marker of an earlier stop.
      const marker = path.join(root, "runtime", SERVICE_STOP_MARKER_FILE);
      assert.isTrue(yield* fs.exists(marker));
      yield* Effect.promise(() => stopping);
      assert.isTrue(yield* fs.exists(marker));
      yield* Effect.promise(() => running);
    }),
  );

  it.effect("commits only after the trial reports prepared", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-launcher-flow-" });
      const statePath = path.join(root, "runtime", "service-state.json");
      const databasePath = path.join(root, "userdata", "state.sqlite");
      yield* fs.makeDirectory(path.dirname(databasePath), { recursive: true });
      yield* fs.writeFileString(databasePath, "before trial");
      const encodedDatabasePath = JSON.stringify(databasePath);
      const childSource = `
const context = JSON.parse(process.env.T3_SERVICE_LAUNCHER_CONTEXT);
if (context.update?.status === "pending") {
  process.send({ type: "prepared", updateId: context.update.id });
  process.on("message", (message) => {
    if (message.type === "committed") process.exit(0);
  });
} else if (context.update === undefined) {
  process.send({ type: "request-update", targetVersion: "1.1.0", dbPath: ${encodedDatabasePath} });
  setInterval(() => {}, 1_000);
} else {
  process.exit(0);
}
`;
      for (const version of ["1.0.0", "1.1.0"]) {
        yield* writeFakeRuntime(
          fs,
          path,
          path.join(root, "runtime", "versions", version),
          childSource,
        );
      }
      yield* Effect.promise(() =>
        writeServiceState(statePath, {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.0.0",
        }),
      );

      const launcher = makeLauncher(root, yield* Effect.promise(() => readServiceState(statePath)));
      yield* runUpdate(launcher);

      const state = yield* Effect.promise(() => readServiceState(statePath));
      assert.equal(state.activeVersion, "1.1.0");
      assert.equal(state.update?.status, "committed");
    }),
  );

  it.effect("confirms a committed update before dropping its backup", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-slow-discard-" });
      const statePath = path.join(root, "runtime", "service-state.json");
      const databasePath = path.join(root, "userdata", "state.sqlite");
      const backupPath = path.join(root, "runtime", "db-backup", "update-1");
      yield* fs.makeDirectory(path.dirname(databasePath), { recursive: true });
      yield* fs.writeFileString(databasePath, "before trial");
      const childSource = `
import { existsSync } from "node:fs";
const context = JSON.parse(process.env.T3_SERVICE_LAUNCHER_CONTEXT);
let confirmed = false;
process.on("message", (message) => {
  if (message.type === "committed" && message.updateId === context.update.id) {
    confirmed = existsSync(${JSON.stringify(backupPath)});
  }
  if (message.type === "discard-started") process.send(confirmed);
});
process.send({ type: "prepared", updateId: context.update.id });
`;
      for (const version of ["1.0.0", "1.1.0"]) {
        yield* writeFakeRuntime(
          fs,
          path,
          path.join(root, "runtime", "versions", version),
          childSource,
        );
      }
      yield* Effect.promise(() =>
        writeServiceState(statePath, {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.0.0",
          update: {
            id: "update-1",
            fromVersion: "1.0.0",
            targetVersion: "1.1.0",
            dbPath: databasePath,
            status: "pending",
          },
        }),
      );
      const discardStarted = Promise.withResolvers<void>();
      const releaseDiscard = Promise.withResolvers<void>();
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          slowRm.path = backupPath;
          slowRm.started = () => discardStarted.resolve();
          slowRm.wait = releaseDiscard.promise;
        }),
        () =>
          Effect.sync(() => {
            releaseDiscard.resolve();
            slowRm.path = undefined;
            slowRm.started = undefined;
            slowRm.wait = undefined;
          }),
      );
      const launcher = makeLauncher(root, yield* Effect.promise(() => readServiceState(statePath)));
      const running = launcher.run();
      yield* Effect.addFinalizer(() =>
        Effect.promise(async () => {
          releaseDiscard.resolve();
          await launcher.stop("SIGTERM");
          await running;
        }),
      );

      yield* Effect.promise(() => discardStarted.promise);
      // Messages on this channel arrive in order. Even a stalled trial can tell
      // whether the launcher sent confirmation before it started discarding.
      const trial = spawnedChildren.at(-1)!;
      const confirmed = Promise.withResolvers<unknown>();
      trial.once("message", confirmed.resolve);
      trial.once("exit", confirmed.resolve);
      trial.send({ type: "discard-started" });
      assert.isTrue(yield* Effect.promise(() => confirmed.promise));
      releaseDiscard.resolve();
      yield* Effect.promise(() => launcher.stop("SIGTERM"));
      yield* Effect.promise(() => running);
      assert.isFalse(yield* fs.exists(backupPath));
    }),
  );

  it.effect("rolls back a trial that reports the wrong update ID", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-launcher-rollback-" });
      const statePath = path.join(root, "runtime", "service-state.json");
      const databasePath = path.join(root, "userdata", "state.sqlite");
      yield* fs.makeDirectory(path.dirname(databasePath), { recursive: true });
      yield* fs.writeFileString(databasePath, "before trial");
      const encodedDatabasePath = JSON.stringify(databasePath);
      const childSource = `
const context = JSON.parse(process.env.T3_SERVICE_LAUNCHER_CONTEXT);
if (context.update?.status === "pending") {
  process.send({ type: "prepared", updateId: "wrong-update" });
} else if (context.update === undefined) {
  process.send({ type: "request-update", targetVersion: "1.1.0", dbPath: ${encodedDatabasePath} });
  setInterval(() => {}, 1_000);
} else {
  process.exit(0);
}
`;
      for (const version of ["1.0.0", "1.1.0"]) {
        yield* writeFakeRuntime(
          fs,
          path,
          path.join(root, "runtime", "versions", version),
          childSource,
        );
      }
      yield* Effect.promise(() =>
        writeServiceState(statePath, {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.0.0",
        }),
      );

      const launcher = makeLauncher(root, yield* Effect.promise(() => readServiceState(statePath)));
      yield* runUpdate(launcher);

      const state = yield* Effect.promise(() => readServiceState(statePath));
      assert.equal(state.activeVersion, "1.0.0");
      assert.equal(state.update?.status, "rolled-back");
      assert.equal(
        state.update?.status === "rolled-back" ? state.update.reason : undefined,
        "invalid-prepared",
      );
    }),
  );

  // Migrations on a large database can keep a trial busy for minutes before it
  // reports prepared. Only a trial that stays stuck past the window rolls back.
  it.effect.each([
    { prepares: true, status: "committed", activeVersion: "1.1.0" },
    { prepares: false, status: "rolled-back", activeVersion: "1.0.0" },
  ] as const)(
    "gives a trial the full prepared window (prepares: $prepares)",
    ({ prepares, status, activeVersion }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-launcher-slow-" });
        const statePath = path.join(root, "runtime", "service-state.json");
        const databasePath = path.join(root, "userdata", "state.sqlite");
        yield* fs.makeDirectory(path.dirname(databasePath), { recursive: true });
        yield* fs.writeFileString(databasePath, "before trial");
        // The trial stands in for slow migrations: it reports prepared only
        // when the test tells it to.
        const childSource = `
const context = JSON.parse(process.env.T3_SERVICE_LAUNCHER_CONTEXT);
if (context.update?.status !== "pending") process.exit(0);
process.on("message", (message) => {
  if (message.type === "test-prepare") process.send({ type: "prepared", updateId: context.update.id });
  if (message.type === "committed") process.exit(0);
});
setInterval(() => {}, 1_000);
`;
        for (const version of ["1.0.0", "1.1.0"]) {
          yield* writeFakeRuntime(
            fs,
            path,
            path.join(root, "runtime", "versions", version),
            childSource,
          );
        }
        yield* Effect.promise(() =>
          writeServiceState(statePath, {
            protocol: SERVICE_LAUNCHER_PROTOCOL,
            activeVersion: "1.0.0",
            update: {
              id: "update-1",
              fromVersion: "1.0.0",
              targetVersion: "1.1.0",
              dbPath: databasePath,
              status: "pending",
            },
          }),
        );

        // Effect schedules on setImmediate, so faking only timeouts leaves it running.
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        yield* Effect.addFinalizer(() => Effect.sync(() => vi.useRealTimers()));
        const launcher = makeLauncher(
          root,
          yield* Effect.promise(() => readServiceState(statePath)),
        );
        // Each run ends when the final active child exits on its own.
        const running = launcher.run().then(
          () => Promise.reject(new Error("launcher unexpectedly completed")),
          () => Promise.resolve(),
        );
        // The prepared timer is armed once the trial has spawned.
        yield* Effect.promise(() =>
          vi.waitFor(() => assert.equal(vi.getTimerCount(), 1), { timeout: 10_000 }),
        );
        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(121_000));
        if (prepares) spawnedChildren.at(-1)!.send({ type: "test-prepare" });
        else yield* Effect.promise(() => vi.advanceTimersByTimeAsync(PREPARED_TIMEOUT_MS));
        yield* Effect.promise(() => running);

        const state = yield* Effect.promise(() => readServiceState(statePath));
        assert.equal(state.activeVersion, activeVersion);
        assert.equal(state.update?.status, status);
        if (!prepares) {
          assert.equal(
            state.update?.status === "rolled-back" ? state.update.reason : undefined,
            "prepared-timeout",
          );
        }
      }),
  );

  it.effect.each(["file", "symlink", "dangling symlink"] as const)(
    "restores the database when a migrating trial exits, with the database a %s",
    (kind) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-launcher-db-" });
        const statePath = path.join(root, "runtime", "service-state.json");
        const databasePath = path.join(root, "userdata", "state.sqlite");
        // A symlinked database keeps its link: rollback restores the file it points to,
        // even one the trial left missing, as a crash during a macOS clone restore can.
        // The dangling case reaches its file through a directory link and a relative
        // `..` link, which only resolves correctly by following the directory link.
        const databaseFile =
          kind === "file" ? databasePath : path.join(root, "data", "original.sqlite");
        const linkTarget = kind === "dangling symlink" ? "../original.sqlite" : databaseFile;
        const original = "database before migration";
        yield* fs.makeDirectory(path.dirname(databaseFile), { recursive: true });
        if (kind === "dangling symlink") {
          yield* fs.makeDirectory(path.join(root, "data", "sub"));
          yield* fs.symlink(path.join(root, "data", "sub"), path.dirname(databasePath));
        } else {
          yield* fs.makeDirectory(path.dirname(databasePath), { recursive: true });
        }
        yield* fs.writeFileString(databaseFile, original);
        if (kind !== "file") yield* fs.symlink(linkTarget, databasePath);
        // SQLite keeps the log beside the file a symlink resolves to, not beside the link.
        yield* fs.writeFileString(`${databaseFile}-wal`, "wal before migration");
        const encodedDatabasePath = JSON.stringify(databasePath);
        const childSource = `
import { realpathSync, unlinkSync, writeFileSync } from "node:fs";
const context = JSON.parse(process.env.T3_SERVICE_LAUNCHER_CONTEXT);
if (context.update?.status === "pending") {
  writeFileSync(context.update.dbPath, "database after migration");
  writeFileSync(realpathSync(context.update.dbPath) + "-wal", "trial wal");
  writeFileSync(realpathSync(context.update.dbPath) + "-shm", "trial shm");
  ${kind === "dangling symlink" ? "unlinkSync(realpathSync(context.update.dbPath));" : ""}
  process.exit(1);
} else if (context.update === undefined) {
  process.send({ type: "request-update", targetVersion: "1.1.0", dbPath: ${encodedDatabasePath} });
  setInterval(() => {}, 1_000);
} else {
  process.exit(0);
}
`;
        for (const version of ["1.0.0", "1.1.0"]) {
          yield* writeFakeRuntime(
            fs,
            path,
            path.join(root, "runtime", "versions", version),
            childSource,
          );
        }
        yield* Effect.promise(() =>
          writeServiceState(statePath, {
            protocol: SERVICE_LAUNCHER_PROTOCOL,
            activeVersion: "1.0.0",
          }),
        );

        const launcher = makeLauncher(
          root,
          yield* Effect.promise(() => readServiceState(statePath)),
        );
        yield* runUpdate(launcher);

        const state = yield* Effect.promise(() => readServiceState(statePath));
        assert.equal(state.activeVersion, "1.0.0");
        assert.equal(state.update?.status, "rolled-back");
        assert.equal(yield* fs.readFileString(databaseFile), original);
        if (kind !== "file") assert.equal(yield* fs.readLink(databasePath), linkTarget);
        assert.isFalse(yield* fs.exists(path.join(root, "original.sqlite")));
        assert.equal(yield* fs.readFileString(`${databaseFile}-wal`), "wal before migration");
        if (kind !== "file") {
          assert.isFalse(yield* fs.exists(`${databasePath}-wal`));
          assert.isFalse(yield* fs.exists(`${databasePath}-shm`));
        }
        assert.notEqual(
          yield* fs.readFileString(`${databaseFile}-shm`).pipe(Effect.orElseSucceed(() => "")),
          "trial shm",
        );
        const updateId = state.update?.id;
        assert.isDefined(updateId);
        assert.isFalse(yield* fs.exists(path.join(root, "runtime", "db-backup", updateId)));
      }),
  );

  it.effect.each(["missing database", "short database", "missing WAL"] as const)(
    "stops before undoing an update with a damaged backup (%s)",
    (fault) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-damaged-copy-" });
        const statePath = path.join(root, "runtime", "service-state.json");
        const dbPath = path.join(root, "userdata", "statev2.sqlite");
        const backup = path.join(root, "runtime", "db-backup", "update-1");
        yield* fs.makeDirectory(path.dirname(dbPath), { recursive: true });
        yield* fs.writeFileString(dbPath, "before trial");
        yield* fs.writeFileString(dbPath + "-wal", "before wal");
        const pending = {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.0.0",
          update: {
            id: "update-1",
            fromVersion: "1.0.0",
            targetVersion: "1.1.0",
            dbPath,
            status: "pending",
          },
        } as const;
        yield* Effect.promise(() => writeServiceState(statePath, pending));
        const damaged = path.join(backup, fault === "missing WAL" ? "database-wal" : "database");
        yield* writeFakeRuntime(
          fs,
          path,
          path.join(root, "runtime", "versions", "1.1.0"),
          `
const { unlinkSync, truncateSync, writeFileSync } = require("node:fs");
const dbPath = JSON.parse(process.env.T3_SERVICE_LAUNCHER_CONTEXT).update.dbPath;
writeFileSync(dbPath, "trial database");
writeFileSync(dbPath + "-wal", "trial wal");
const damaged = ${JSON.stringify(damaged)};
${fault === "short database" ? "truncateSync(damaged, 2);" : "unlinkSync(damaged);"}
process.exit(1);
`,
        );
        const launcher = makeLauncher(root, pending);
        const error = yield* Effect.promise(() => launcher.run().catch((cause: Error) => cause));
        assert.isTrue(yield* fs.exists(dbPath));
        assert.equal(yield* fs.readFileString(dbPath), "trial database");
        assert.equal(yield* fs.readFileString(dbPath + "-wal"), "trial wal");
        assert.isTrue(yield* fs.exists(backup));
        assert.deepEqual(yield* Effect.promise(() => readServiceState(statePath)), pending);
        assert.include(String(error), "incomplete");

        // A second start must not run the migration again against a broken rollback copy.
        const before = spawnedChildren.length;
        const retry = makeLauncher(root, pending);
        yield* Effect.promise(() => retry.run().catch(() => undefined));
        assert.equal(spawnedChildren.length, before);
        yield* fs.writeFileString(damaged, fault === "missing WAL" ? "before wal" : "before trial");
        yield* fs.writeFileString(path.join(backup, ".restore-pending"), "");
        const repaired = makeLauncher(root, pending);
        yield* Effect.promise(() => repaired.run().catch(() => undefined));
        assert.equal(yield* fs.readFileString(dbPath), "before trial");
        assert.equal(yield* fs.readFileString(dbPath + "-wal"), "before wal");
        assert.isFalse(yield* fs.exists(backup));
      }),
  );

  it.effect("a resumed rollback leaves another server's database and the recovery copy alone", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-owned-restore-" });
      const statePath = path.join(root, "runtime", "service-state.json");
      const dbPath = path.join(root, "userdata", "statev2.sqlite");
      const backup = path.join(root, "runtime", "db-backup", "update-1");
      yield* fs.makeDirectory(path.dirname(dbPath), { recursive: true });
      yield* fs.makeDirectory(backup, { recursive: true });
      yield* fs.writeFileString(path.join(backup, "database"), "old");
      yield* fs.writeFileString(path.join(backup, ".restore-pending"), "");
      yield* fs.writeFileString(dbPath, "in use");
      yield* fs.writeFileString(dbPath + "-wal", "latest messages");
      const pending = {
        protocol: SERVICE_LAUNCHER_PROTOCOL,
        activeVersion: "1.0.0",
        update: {
          id: "update-1",
          fromVersion: "1.0.0",
          targetVersion: "1.1.0",
          dbPath,
          status: "pending",
        },
      } as const;
      yield* Effect.promise(() => writeServiceState(statePath, pending));
      const other = new NodeSqlite.DatabaseSync(path.join(root, "userdata", "server-owner.sqlite"));
      yield* Effect.addFinalizer(() => Effect.sync(() => other.close()));
      other.exec("BEGIN EXCLUSIVE");
      const refused = Promise.withResolvers<void>();
      const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
        if (String(chunk).includes("owns this SSHCode home")) refused.resolve();
        return true;
      });
      yield* Effect.addFinalizer(() => Effect.sync(() => spy.mockRestore()));
      const launcher = makeLauncher(root, pending);
      const running = launcher.run().catch(() => undefined);
      yield* Effect.promise(() => Promise.race([running, refused.promise]));
      yield* Effect.promise(() => launcher.stop("SIGTERM"));
      yield* Effect.promise(() => running);
      assert.equal(yield* fs.readFileString(dbPath), "in use");
      assert.equal(yield* fs.readFileString(dbPath + "-wal"), "latest messages");
      assert.equal(yield* fs.readFileString(path.join(backup, "database")), "old");
      const state = yield* Effect.promise(() => readServiceState(statePath));
      assert.equal(state.update?.status, "failed");
      // A restart must neither retry the restore nor throw away the old copy.
      yield* Effect.promise(() =>
        makeLauncher(root, state)
          .run()
          .catch(() => undefined),
      );
      assert.equal(yield* fs.readFileString(path.join(backup, "database")), "old");
    }),
  );

  const requestRejectedUpdate = (backupSpaceProbe: Partial<BackupSpaceProbe>) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-launcher-space-" });
      const statePath = path.join(root, "runtime", "service-state.json");
      const databasePath = path.join(root, "userdata", "state.sqlite");
      const replyPath = path.join(root, "rejection.txt");
      const trialMarker = path.join(root, "trial-started");
      yield* fs.makeDirectory(path.dirname(databasePath), { recursive: true });
      yield* fs.writeFileString(databasePath, "database");
      const encoded = JSON.stringify({ databasePath, replyPath, trialMarker });
      const childSource = `
import { writeFileSync } from "node:fs";
const paths = ${encoded};
const context = JSON.parse(process.env.T3_SERVICE_LAUNCHER_CONTEXT);
if (context.update?.status === "pending") {
  writeFileSync(paths.trialMarker, "started");
  process.exit(1);
} else if (context.update === undefined) {
  process.on("message", (message) => {
    if (message.type === "update-rejected") {
      writeFileSync(paths.replyPath, message.reason);
      process.exit(0);
    }
  });
  process.send({ type: "request-update", targetVersion: "1.1.0", dbPath: paths.databasePath });
  setInterval(() => {}, 1_000);
} else {
  process.exit(0);
}
`;
      for (const version of ["1.0.0", "1.1.0"]) {
        yield* writeFakeRuntime(
          fs,
          path,
          path.join(root, "runtime", "versions", version),
          childSource,
        );
      }
      yield* Effect.promise(() =>
        writeServiceState(statePath, {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.0.0",
        }),
      );

      const launcher = makeLauncher(
        root,
        yield* Effect.promise(() => readServiceState(statePath)),
        { backupSpaceProbe },
      );
      yield* Effect.promise(() =>
        launcher.run().then(
          () => Promise.reject(new Error("launcher unexpectedly completed")),
          () => Promise.resolve(),
        ),
      );

      return {
        reason: yield* fs.readFileString(replyPath),
        trialStarted: yield* fs.exists(trialMarker),
        state: yield* Effect.promise(() => readServiceState(statePath)),
      };
    });

  it.effect("refuses a backup that cannot fit and leaves the server running", () =>
    Effect.gen(function* () {
      const { reason, trialStarted, state } = yield* requestRejectedUpdate({
        readFreeBytes: () => Promise.resolve(0),
        canClone: () => Promise.resolve(true),
      });

      assert.include(reason, "Not enough free disk space");
      assert.include(reason, "The server was not stopped");
      assert.isFalse(trialStarted);
      assert.equal(state.activeVersion, "1.0.0");
      assert.isUndefined(state.update);
    }),
  );

  it.effect("refuses the update when free space cannot be checked", () =>
    Effect.gen(function* () {
      const { reason, trialStarted, state } = yield* requestRejectedUpdate({
        readFreeBytes: () => Promise.reject(new Error("statfs unavailable")),
      });

      assert.include(
        reason,
        "Could not check that the database backup fits before updating: statfs unavailable",
      );
      assert.isFalse(trialStarted);
      assert.equal(state.activeVersion, "1.0.0");
      assert.isUndefined(state.update);
    }),
  );

  it.effect("records no update when the server exits during the backup check", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-launcher-exit-" });
      const statePath = path.join(root, "runtime", "service-state.json");
      const databasePath = path.join(root, "userdata", "state.sqlite");
      yield* fs.makeDirectory(path.dirname(databasePath), { recursive: true });
      yield* fs.writeFileString(databasePath, "database");
      const encoded = JSON.stringify({ databasePath });
      const childSource = `
const paths = ${encoded};
process.send({ type: "request-update", targetVersion: "1.1.0", dbPath: paths.databasePath }, () =>
  process.exit(3),
);
setInterval(() => {}, 1_000);
`;
      for (const version of ["1.0.0", "1.1.0"]) {
        yield* writeFakeRuntime(
          fs,
          path,
          path.join(root, "runtime", "versions", version),
          childSource,
        );
      }
      yield* Effect.promise(() =>
        writeServiceState(statePath, {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.0.0",
        }),
      );
      const launcher = makeLauncher(
        root,
        yield* Effect.promise(() => readServiceState(statePath)),
        {
          backupSpaceProbe: {
            // Answer only once the server that asked has disconnected.
            readFreeBytes: () => {
              const child = spawnedChildren.at(-1)!;
              return new Promise((resolve) => {
                if (!child.connected) resolve(Number.MAX_SAFE_INTEGER);
                else child.once("disconnect", () => resolve(Number.MAX_SAFE_INTEGER));
              });
            },
          },
        },
      );
      const failure = yield* Effect.promise(() =>
        launcher.run().then(
          () => new Error("launcher unexpectedly completed"),
          (cause: unknown) => cause as Error,
        ),
      );

      // Said of every server that ends by itself, also one that ran for weeks.
      assert.include(failure.message, "SSHCode's server stopped by itself (3)");
      const state = yield* Effect.promise(() => readServiceState(statePath));
      assert.equal(state.activeVersion, "1.0.0");
      assert.isUndefined(state.update);
    }),
  );

  it.effect("checks database backup space against clone or full-copy needs", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-launcher-blocker-" });
      const databasePath = path.join(root, "state.sqlite");
      yield* writeSparseFile(databasePath, 10 * 1024 ** 3);
      const check = (free: number, cloneable: boolean) =>
        Effect.promise(() =>
          databaseBackupBlocker(root, databasePath, {
            readFreeBytes: () => Promise.resolve(free),
            canClone: () => Promise.resolve(cloneable),
          }),
        );

      // A full copy fits: no clone needed.
      assert.isUndefined(yield* check(11 * 1024 ** 3, false));
      // A clone needs 10% headroom for the trial's writes, at least 1 GiB.
      assert.isUndefined(yield* check(1.5 * 1024 ** 3, true));
      assert.include((yield* check(0.5 * 1024 ** 3, true)) ?? "", "1.0 GB needed, 0.5 GB free");
      // A filesystem that cannot clone needs room for the full copy.
      const blocker = yield* check(8 * 1024 ** 3, false);
      assert.include(blocker ?? "", "Not enough free disk space");
      assert.include(blocker ?? "", "10.5 GB needed, 8.0 GB free");
      assert.include(blocker ?? "", "The server was not stopped");
    }),
  );

  it.effect("fails the backup check when the database cannot be inspected", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-launcher-blocker-" });
      const error = yield* Effect.promise(() =>
        databaseBackupBlocker(root, path.join(root, "missing.sqlite"), {
          readFreeBytes: () => Promise.resolve(0),
        }).then(
          () => undefined,
          (cause: unknown) => cause,
        ),
      );
      assert.equal((error as NodeJS.ErrnoException | undefined)?.code, "ENOENT");
    }),
  );

  it.effect("recognizes a clone into the backup directory on this filesystem", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-launcher-clone-" });
      const databasePath = path.join(root, "userdata", "state.sqlite");
      yield* fs.makeDirectory(path.dirname(databasePath), { recursive: true });
      yield* fs.writeFileString(databasePath, "database");
      // With no free space, the result shows which requirement applied.
      const blocker = yield* Effect.promise(() =>
        databaseBackupBlocker(root, databasePath, { readFreeBytes: () => Promise.resolve(0) }),
      );
      // A tiny database: 1.0 GB is the clone minimum, 0.0 GB the full copy. The
      // macOS temp directory is on APFS, so the clone requirement applies there.
      assert.include(
        blocker ?? "",
        // oxlint-disable-next-line t3code/no-global-process-runtime -- mirrors the standalone launcher's own platform check.
        process.platform === "darwin" ? "1.0 GB needed, 0.0 GB free" : "GB needed, 0.0 GB free",
      );
      // Linux probes leave nothing behind in the backup directory.
      assert.deepEqual(yield* fs.readDirectory(path.join(root, "runtime", "db-backup")), []);
    }),
  );

  it.effect.each(["copies", "rejects clone flags"] as const)(
    "keeps WAL commits in the backup when another process closes the database mid-copy and cp %s",
    (cp) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-backup-bystander-" });
        const statePath = path.join(root, "runtime", "service-state.json");
        const dbPath = path.join(root, "userdata", "state.sqlite");
        yield* fs.makeDirectory(path.dirname(dbPath), { recursive: true });

        // A server stopped with its latest commits only in the WAL.
        const server = new NodeSqlite.DatabaseSync(dbPath);
        server.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;");
        server.exec(
          "CREATE TABLE events (payload TEXT); INSERT INTO events VALUES ('checkpointed');",
        );
        server.exec("PRAGMA wal_checkpoint(TRUNCATE); INSERT INTO events VALUES ('only in WAL');");
        for (const suffix of ["", "-wal", "-shm"]) {
          yield* fs.copyFile(`${dbPath}${suffix}`, `${dbPath}${suffix}.left`);
        }
        server.close();
        for (const suffix of ["", "-wal", "-shm"]) {
          yield* fs.rename(`${dbPath}${suffix}.left`, `${dbPath}${suffix}`);
        }

        // A CLI command such as `t3 auth session issue` opens and closes the database mid-copy.
        const bin = path.join(root, "bin");
        yield* fs.makeDirectory(bin, { recursive: true });
        yield* fs.writeFileString(
          path.join(bin, "cp"),
          `#!${process.execPath}
const { copyFileSync } = require("node:fs");
const args = process.argv.slice(2);
const [source, destination] = args.slice(-2);
const rejected = ${cp === "rejects clone flags"} && args.length > 2;
if (!rejected) copyFileSync(source, destination);
if (destination.endsWith("/database") || destination.endsWith("/database-wal")) {
  const bystander = new (require("node:sqlite").DatabaseSync)(source.replace(/-wal$/, ""));
  bystander.prepare("SELECT count(*) FROM sqlite_schema").get();
  bystander.close();
}
process.exit(rejected ? 1 : 0);
`,
        );
        yield* fs.chmod(path.join(bin, "cp"), 0o755);
        // The launcher only shells out to cp on Linux and macOS.
        vi.stubEnv("PATH", `${bin}:${(yield* HostProcess.Environment).PATH ?? ""}`);
        yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllEnvs()));

        const childSource = `
const context = JSON.parse(process.env.T3_SERVICE_LAUNCHER_CONTEXT);
process.exit(context.update?.status === "pending" ? 1 : 0);
`;
        for (const version of ["1.0.0", "1.1.0"]) {
          yield* writeFakeRuntime(
            fs,
            path,
            path.join(root, "runtime", "versions", version),
            childSource,
          );
        }
        const pending = {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.0.0",
          update: {
            id: "update-1",
            fromVersion: "1.0.0",
            targetVersion: "1.1.0",
            dbPath,
            status: "pending",
          },
        } as const;
        yield* Effect.promise(() => writeServiceState(statePath, pending));
        const launcher = makeLauncher(root, pending, {
          backupSpaceProbe: { canClone: async () => false },
        });
        yield* Effect.promise(() =>
          launcher.run().then(
            () => Promise.reject(new Error("launcher unexpectedly completed")),
            () => Promise.resolve(),
          ),
        );

        const state = yield* Effect.promise(() => readServiceState(statePath));
        assert.equal(state.update?.status, "rolled-back");
        const restored = new NodeSqlite.DatabaseSync(dbPath);
        try {
          assert.deepEqual(
            restored
              .prepare("SELECT payload FROM events ORDER BY rowid")
              .all()
              .map((row) => row.payload),
            ["checkpointed", "only in WAL"],
          );
        } finally {
          restored.close();
        }
      }),
  );

  it.effect("logs why the pre-update database backup failed", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-backup-failed-" });
      const statePath = path.join(root, "runtime", "service-state.json");
      const dbPath = path.join(root, "userdata", "missing.sqlite");
      for (const version of ["1.0.0", "1.1.0"]) {
        yield* writeFakeRuntime(
          fs,
          path,
          path.join(root, "runtime", "versions", version),
          "process.exit(0);",
        );
      }
      const pending = {
        protocol: SERVICE_LAUNCHER_PROTOCOL,
        activeVersion: "1.0.0",
        update: {
          id: "update-1",
          fromVersion: "1.0.0",
          targetVersion: "1.1.0",
          dbPath,
          status: "pending",
        },
      } as const;
      yield* Effect.promise(() => writeServiceState(statePath, pending));
      const lines: Array<string> = [];
      const writeSpy = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
        lines.push(String(chunk));
        return true;
      });
      yield* Effect.addFinalizer(() => Effect.sync(() => writeSpy.mockRestore()));
      const launcher = makeLauncher(root, pending, {
        backupSpaceProbe: { canClone: async () => false },
      });
      yield* Effect.promise(() => launcher.run().catch(() => undefined));

      const state = yield* Effect.promise(() => readServiceState(statePath));
      assert.equal(state.update?.status, "failed");
      assert.equal(
        state.update?.status === "failed" ? state.update.reason : undefined,
        "db-backup-failed",
      );
      assert.isTrue(
        lines.some((line) => line.includes("Backing up the database") && line.includes("ENOENT")),
      );
    }),
  );
});
