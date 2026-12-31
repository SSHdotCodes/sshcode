import type { DesktopServerTrouble } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import {
  DESKTOP_BACKEND_CHALLENGE_HEADER,
  DESKTOP_BACKEND_PROOF_HEADER,
  computeDesktopBackendProof,
} from "@t3tools/shared/desktopBootstrapToken";
import * as NetService from "@t3tools/shared/Net";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientResponse } from "effect/http";
import { ChildProcessSpawner } from "effect/process";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopState from "../app/DesktopState.ts";
import { FreeDiskBytes } from "../app/folderTrouble.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopWindow from "../window/DesktopWindow.ts";
import type { DesktopBackendSnapshot, DesktopBackendStartConfig } from "./DesktopBackendManager.ts";
import * as DesktopBackendPool from "./DesktopBackendPool.ts";
import * as DesktopServerExposure from "./DesktopServerExposure.ts";
import * as DesktopServerWatch from "./DesktopServerWatch.ts";

const running: DesktopBackendSnapshot = {
  desiredRunning: true,
  ready: true,
  activePid: Option.some(7),
  restartAttempt: 0,
  restartScheduled: false,
};
const failing = (restartAttempt: number): DesktopBackendSnapshot => ({
  desiredRunning: true,
  ready: false,
  activePid: Option.none(),
  restartAttempt,
  restartScheduled: true,
});

const diskError = (code: string) =>
  PlatformError.systemError({
    _tag: "Unknown",
    module: "FileSystem",
    method: "writeFile",
    cause: Object.assign(new Error(code), { code }),
  });

function setup(
  options: {
    readonly platform?: NodeJS.Platform;
    readonly fixedPort?: number;
    readonly bootstrapSecret?: string;
    readonly proveServer?: boolean;
  } = {},
) {
  const world = {
    snapshot: running,
    answers: true,
    proveServer: options.proveServer ?? true,
    writeError: undefined as PlatformError.PlatformError | undefined,
    takenPorts: new Set<number>(),
    port: options.fixedPort ?? 3873,
    sent: [] as Array<DesktopServerTrouble | null>,
    windowsOpened: 0,
    freeBytes: 50 * 1024 ** 3,
    calls: [] as string[],
  };
  const primary = {
    id: DesktopBackendPool.PRIMARY_INSTANCE_ID,
    label: Effect.succeed("Mac"),
    snapshot: Effect.sync(() => world.snapshot),
    currentConfig: Effect.sync(() =>
      Option.some({
        httpBaseUrl: new URL(`http://127.0.0.1:${world.port}`),
        ...(options.bootstrapSecret !== undefined
          ? { bootstrap: { desktopBootstrapSecret: options.bootstrapSecret } }
          : {}),
      } as DesktopBackendStartConfig),
    ),
    start: Effect.sync(() => void world.calls.push("start")),
    stop: () => Effect.sync(() => void world.calls.push("stop")),
    waitForReady: () => Effect.succeed(true),
  } satisfies DesktopBackendPool.DesktopBackendInstance;
  const layer = DesktopServerWatch.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        DesktopBackendPool.layerTest([primary]),
        Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
          platform: options.platform ?? "darwin",
          stateDir: "/state",
          logDir: "/state/logs",
          path: { join: (...parts: string[]) => parts.join("/") },
          configuredBackendPort: Option.fromUndefinedOr(options.fixedPort),
        } as unknown as DesktopEnvironment.DesktopEnvironment["Service"]),
        Layer.succeed(DesktopServerExposure.DesktopServerExposure, {
          backendConfig: Effect.sync(() => ({ port: world.port })),
          configureFromSettings: ({ port }: { readonly port: number }) =>
            Effect.sync(() => {
              world.port = port;
            }),
        } as unknown as DesktopServerExposure.DesktopServerExposure["Service"]),
        Layer.succeed(DesktopWindow.DesktopWindow, {
          createMainIfBackendReady: Effect.sync(() => void (world.windowsOpened += 1)),
        } as unknown as DesktopWindow.DesktopWindow["Service"]),
        Layer.succeed(ElectronWindow.ElectronWindow, {
          sendAll: (_channel: string, trouble: DesktopServerTrouble | null) =>
            Effect.sync(() => void world.sent.push(trouble)),
        } as unknown as ElectronWindow.ElectronWindow["Service"]),
        Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make((request) => {
            if (!world.answers) return Effect.never;
            const challenge = request.headers[DESKTOP_BACKEND_CHALLENGE_HEADER];
            const headers: Record<string, string> = {};
            if (
              options.bootstrapSecret !== undefined &&
              world.proveServer &&
              typeof challenge === "string"
            ) {
              headers[DESKTOP_BACKEND_PROOF_HEADER] = computeDesktopBackendProof(
                options.bootstrapSecret,
                challenge,
              );
            }
            return Effect.succeed(
              HttpClientResponse.fromWeb(request, new Response("{}", { headers })),
            );
          }),
        ),
        Layer.succeed(NetService.NetService, {
          canListenOnHost: (port: number) => Effect.sync(() => !world.takenPorts.has(port)),
        } as unknown as NetService.NetService["Service"]),
        Layer.mock(ChildProcessSpawner.ChildProcessSpawner)({}),
        FileSystem.layerNoop({
          makeDirectory: () => Effect.void,
          writeFile: () => (world.writeError ? Effect.fail(world.writeError) : Effect.void),
          remove: () => Effect.void,
        }),
        Path.layer,
        Layer.succeed(FreeDiskBytes, () => Effect.sync(() => world.freeBytes)),
      ),
    ),
    Layer.provideMerge(DesktopState.layer),
  );
  return { world, layer };
}

/** Runs the watch in the background and hands its service to the test. */
const watching = <A, E>(
  layer: ReturnType<typeof setup>["layer"],
  test: (
    watch: DesktopServerWatch.DesktopServerWatch["Service"],
  ) => Effect.Effect<A, E, DesktopServerWatch.DesktopServerWatch | DesktopState.DesktopState>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const watch = yield* DesktopServerWatch.DesktopServerWatch;
      yield* Effect.forkScoped(watch.run);
      yield* Effect.yieldNow;
      return yield* test(watch);
    }),
  ).pipe(Effect.provide(layer));

describe("DesktopServerWatch", () => {
  it.effect(
    "tells about a silent server only after minutes, and never restarts it by itself",
    () => {
      const { world, layer } = setup();
      return watching(layer, (watch) =>
        Effect.gen(function* () {
          yield* TestClock.adjust("1 minute");
          world.answers = false;
          yield* TestClock.adjust("170 seconds");
          assert.isNull(yield* watch.trouble);
          yield* TestClock.adjust("1 minute");
          assert.equal((yield* watch.trouble)?.kind, "not-answering");
          assert.deepEqual(
            world.sent.map((trouble) => trouble?.kind),
            ["not-answering"],
          );

          yield* TestClock.adjust("60 minutes");
          assert.deepEqual(world.calls, []);
          assert.lengthOf(world.sent, 1);

          world.answers = true;
          yield* TestClock.adjust("30 seconds");
          assert.isNull(yield* watch.trouble);
          assert.isNull(world.sent.at(-1));
        }),
      );
    },
  );

  it.effect("forgets a long stall once the server answers again", () => {
    const { world, layer } = setup();
    return watching(layer, (watch) =>
      Effect.gen(function* () {
        for (let round = 0; round < 5; round += 1) {
          world.answers = false;
          yield* TestClock.adjust("2 minutes");
          world.answers = true;
          yield* TestClock.adjust("30 seconds");
        }
        assert.isNull(yield* watch.trouble);
        assert.deepEqual(world.sent, []);
      }),
    );
  });

  /** Timers run on, while the time of day jumps by `offset.ms`: a sleep, or a changed clock. */
  const withJumpingClock = <A, E, R>(
    test: (offset: { ms: number }) => Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E, R> =>
    Effect.gen(function* () {
      const awake = yield* Clock.Clock;
      const offset = { ms: 0 };
      const clock: Clock.Clock = {
        ...awake,
        sleep: (duration) => awake.sleep(duration),
        currentTimeMillisUnsafe: () => awake.currentTimeMillisUnsafe() + offset.ms,
        currentTimeMillis: Effect.map(awake.currentTimeMillis, (now) => now + offset.ms),
      };
      return yield* test(offset).pipe(Effect.provideService(Clock.Clock, clock));
    });

  it.effect("does not count the hours a computer slept as silence", () => {
    const { world, layer } = setup();
    return withJumpingClock((offset) =>
      watching(layer, (watch) =>
        Effect.gen(function* () {
          world.answers = false;
          yield* TestClock.adjust("40 seconds");
          offset.ms = 8 * 60 * 60_000;
          yield* TestClock.adjust("40 seconds");
          assert.isNull(yield* watch.trouble);
          world.answers = true;
          yield* TestClock.adjust("30 seconds");
          assert.isNull(yield* watch.trouble);
          assert.deepEqual(world.sent, []);
        }),
      ),
    );
  });

  it.effect("still tells about a silent server after the clock was set back", () => {
    const { world, layer } = setup();
    return withJumpingClock((offset) =>
      watching(layer, (watch) =>
        Effect.gen(function* () {
          world.answers = false;
          yield* TestClock.adjust("40 seconds");
          offset.ms = -60 * 60_000;
          yield* TestClock.adjust("5 minutes");
          assert.equal((yield* watch.trouble)?.kind, "not-answering");
        }),
      ),
    );
  });

  it.effect("restarts the server when asked, and not while the app quits", () => {
    const { world, layer } = setup();
    return watching(layer, (watch) =>
      Effect.gen(function* () {
        world.answers = false;
        yield* TestClock.adjust("4 minutes");
        yield* watch.restart;
        assert.deepEqual(world.calls, ["stop", "start"]);
        assert.isNull(yield* watch.trouble);

        const state = yield* DesktopState.DesktopState;
        world.calls.length = 0;
        yield* Ref.set(state.quitting, true);
        yield* watch.restart;
        assert.deepEqual(world.calls, []);
      }),
    );
  });

  it.effect("names what keeps the server from starting, and takes it back once it is up", () => {
    const { world, layer } = setup({ fixedPort: 4100 });
    return watching(layer, (watch) =>
      Effect.gen(function* () {
        world.snapshot = failing(3);
        yield* TestClock.adjust("20 seconds");
        assert.isNull(yield* watch.trouble);

        const titleAfter = (change: () => void) =>
          Effect.sync(change).pipe(
            Effect.andThen(TestClock.adjust("2 seconds")),
            Effect.andThen(watch.trouble),
            Effect.map((trouble) => trouble?.title),
          );
        assert.equal(
          yield* titleAfter(() => {
            world.snapshot = failing(4);
          }),
          "SSHCode's server can't start",
        );
        assert.include((yield* watch.trouble)?.detail, "/state/logs/server-child.log");
        assert.equal(
          yield* titleAfter(() => world.takenPorts.add(4100)),
          "SSHCode's server can't start because another program uses port 4100",
        );
        assert.equal(
          yield* titleAfter(() => {
            world.writeError = diskError("EROFS");
          }),
          "SSHCode's server can't start because it can't write to its folder",
        );
        assert.equal(
          yield* titleAfter(() => {
            world.writeError = diskError("ENOSPC");
          }),
          "SSHCode's server can't start because the disk is full",
        );
        assert.equal(world.port, 4100);
        assert.isUndefined(
          yield* titleAfter(() => {
            world.snapshot = running;
          }),
        );
      }),
    );
  });

  it.effect("does not take its own starting server for a program that holds the port", () => {
    const { world, layer } = setup({ fixedPort: 4100 });
    return watching(layer, (watch) =>
      Effect.gen(function* () {
        world.writeError = diskError("ENOSPC");
        world.snapshot = failing(5);
        yield* TestClock.adjust("20 seconds");
        const said = yield* watch.trouble;
        assert.equal(said?.title, "SSHCode's server can't start because the disk is full");

        // There is room again: the next try has the port and is not ready yet.
        world.writeError = undefined;
        world.takenPorts.add(4100);
        world.snapshot = { ...failing(5), activePid: Option.some(8), restartScheduled: false };
        yield* TestClock.adjust("4 seconds");
        assert.deepEqual(yield* watch.trouble, said);

        world.snapshot = running;
        yield* TestClock.adjust("2 seconds");
        assert.isNull(yield* watch.trouble);
      }),
    );
  });

  it.effect("says that the disk is full while the server runs, until there is room again", () => {
    const { world, layer } = setup();
    return watching(layer, (watch) =>
      Effect.gen(function* () {
        yield* TestClock.adjust("1 minute");
        assert.isNull(yield* watch.trouble);

        world.freeBytes = 0;
        yield* TestClock.adjust("15 seconds");
        assert.deepEqual(yield* watch.trouble, {
          kind: "disk-full",
          title: "The disk is full",
          detail: "SSHCode can't save new messages until you free up some space.",
        });
        // Space comes and goes around the limit without a new notice each time.
        for (const megabytes of [80, 10, 120]) {
          world.freeBytes = megabytes * 1024 ** 2;
          yield* TestClock.adjust("15 seconds");
        }
        assert.lengthOf(world.sent, 1);

        world.freeBytes = 3 * 1024 ** 3;
        yield* TestClock.adjust("15 seconds");
        assert.isNull(yield* watch.trouble);
        assert.deepEqual(world.calls, []);
      }),
    );
  });

  it.effect("tells about a server that starts but never gets ready", () => {
    const { world, layer } = setup();
    world.snapshot = { ...failing(0), activePid: Option.some(7), restartScheduled: false };
    return watching(layer, (watch) =>
      Effect.gen(function* () {
        yield* TestClock.adjust("170 seconds");
        assert.isNull(yield* watch.trouble);
        yield* TestClock.adjust("20 seconds");
        assert.equal((yield* watch.trouble)?.title, "SSHCode's server is taking long to start");
        assert.deepEqual(world.calls, []);

        yield* watch.restart;
        yield* TestClock.adjust("170 seconds");
        assert.isNull(yield* watch.trouble);
      }),
    );
  });

  it.effect("moves to a free port when another program took the server's", () => {
    const { world, layer } = setup();
    return watching(layer, () =>
      Effect.gen(function* () {
        world.takenPorts = new Set([3873, 3874]);
        world.snapshot = failing(2);
        yield* TestClock.adjust("20 seconds");
        assert.equal(world.port, 3873);
        world.snapshot = failing(3);
        yield* TestClock.adjust("2 seconds");
        assert.equal(world.port, 3875);
      }),
    );
  });

  it.effect.each([
    ["linux", 1],
    ["win32", 1],
    ["darwin", 0],
  ] as const)("opens a window on %s when the server takes long", ([platform, opened]) => {
    const { world, layer } = setup({ platform });
    world.snapshot = { ...failing(0), activePid: Option.some(7), restartScheduled: false };
    return watching(layer, () =>
      Effect.gen(function* () {
        yield* TestClock.adjust("8 seconds");
        assert.equal(world.windowsOpened, 0);
        yield* TestClock.adjust("2 seconds");
        assert.equal(world.windowsOpened, opened);
      }),
    );
  });

  it.effect("treats a port responder without a valid bootstrap proof as not answering", () => {
    const { world, layer } = setup({ bootstrapSecret: "c".repeat(64), proveServer: false });
    return watching(layer, (watch) =>
      Effect.gen(function* () {
        yield* TestClock.adjust("190 seconds");
        assert.equal((yield* watch.trouble)?.title, "SSHCode's server has stopped answering");

        world.proveServer = true;
        yield* TestClock.adjust("15 seconds");
        assert.isNull(yield* watch.trouble);
      }),
    );
  });
});
