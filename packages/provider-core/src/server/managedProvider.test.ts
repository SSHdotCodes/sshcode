import { describe, it, assert } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { makeLocalFileTracer, type EffectTraceRecord } from "@t3tools/shared/observability";
import { createModelCapabilities } from "@t3tools/shared/model";
import * as ByteSize from "effect/ByteSize";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";

import * as ProviderHost from "./ProviderHost.ts";
import {
  INTERNET_RECHECK_MS,
  makeManagedServerProvider,
  NO_INTERNET_MESSAGE,
} from "./managedProvider.ts";

const emptyCapabilities = createModelCapabilities({ optionDescriptors: [] });
const fastModeCapabilities = createModelCapabilities({
  optionDescriptors: [
    {
      id: "fastMode",
      label: "Fast Mode",
      type: "boolean",
    },
  ],
});

interface TestSettings {
  readonly enabled: boolean;
}

const maintenanceCapabilities = {
  provider: ProviderDriverKind.make("codex"),
  packageName: "@openai/codex",
  update: {
    command: "npm install -g @openai/codex@latest",

    executable: "npm",

    args: ["install", "-g", "@openai/codex@latest"],

    lockKey: "npm-global",
  },
} as const;

const initialSnapshot: ServerProvider = {
  instanceId: ProviderInstanceId.make("codex"),
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: null,
  status: "warning",
  auth: { status: "unknown" },
  checkedAt: "2026-04-10T00:00:00.000Z",
  message: "Checking provider availability...",
  models: [],
  slashCommands: [],
  skills: [],
};

const refreshedSnapshot: ServerProvider = {
  instanceId: ProviderInstanceId.make("codex"),
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-04-10T00:00:01.000Z",
  models: [],
  slashCommands: [],
  skills: [],
};

const enrichedSnapshot: ServerProvider = {
  ...refreshedSnapshot,
  checkedAt: "2026-04-10T00:00:02.000Z",
  models: [
    {
      slug: "composer-2",
      name: "Composer 2",
      isCustom: false,
      capabilities: fastModeCapabilities,
    },
  ],
};

const refreshedSnapshotSecond: ServerProvider = {
  ...refreshedSnapshot,
  checkedAt: "2026-04-10T00:00:03.000Z",
  message: "Refreshed provider availability again.",
};

/** A host whose settings never change and whose background demand is fixed. */
function layerProviderHost(input: {
  readonly runBackgroundWork: boolean | Effect.Effect<boolean>;
  readonly initialProbeReady?: Effect.Effect<void>;
  readonly internetReachable?: Effect.Effect<boolean>;
  readonly settings?: Pick<ProviderHost.ProviderHost["Service"], "settings">["settings"];
}) {
  return Layer.succeed(
    ProviderHost.ProviderHost,
    ProviderHost.ProviderHost.of({
      paths: {
        cwd: process.cwd(),
        baseDir: "/t3",
        stateDir: "/t3/userdata",
        providerStatusCacheDir: "/t3/caches",
        attachmentsDir: "/t3/userdata/attachments",
      },
      settings: input.settings ?? {
        get: Effect.succeed(DEFAULT_SERVER_SETTINGS),
        withSnapshot: (use) => use(DEFAULT_SERVER_SETTINGS),
        changes: Stream.empty,
        subscribe: Effect.succeed(Stream.empty),
      },
      ...(input.initialProbeReady ? { initialProbeReady: input.initialProbeReady } : {}),
      ...(input.internetReachable ? { internetReachable: input.internetReachable } : {}),
      shouldRunBackgroundWork: () =>
        Effect.isEffect(input.runBackgroundWork)
          ? input.runBackgroundWork
          : Effect.succeed(input.runBackgroundWork),
      resolveAttachmentPath: () => null,
      credentials: () => Effect.die("unused"),
    }),
  );
}

const layerAlwaysRunTest = layerProviderHost({ runBackgroundWork: true });
const layerNeverRunTest = layerProviderHost({ runBackgroundWork: false });

interface WatchedSignInFile {
  readonly size: number;
  readonly mtimeMs: number;
}

const signInFileInfo = (file: WatchedSignInFile): FileSystem.File.Info => ({
  type: "File",
  mtime: Option.some(DateTime.toDateUtc(DateTime.makeUnsafe(file.mtimeMs))),
  atime: Option.none(),
  birthtime: Option.none(),
  dev: 1,
  ino: Option.none(),
  mode: 0o100644,
  nlink: Option.none(),
  uid: Option.none(),
  gid: Option.none(),
  rdev: Option.none(),
  size: ByteSize.bytes(file.size),
  blksize: Option.none(),
  blocks: Option.none(),
});

const makeSignInWatchFixture = Effect.fnUntraced(function* (input: {
  readonly enabled: boolean;
  readonly initialFile?: WatchedSignInFile;
}) {
  const watchedPath = "/provider-home/auth.json";
  const file = yield* Ref.make<WatchedSignInFile | undefined>(input.initialFile);
  const statCalls = yield* Ref.make(0);
  const openCalls = yield* Ref.make(0);
  const checkCalls = yield* Ref.make(0);
  const initialCheckDone = yield* Deferred.make<void>();
  const fileSystem = FileSystem.makeNoop({
    stat: (path) =>
      Effect.gen(function* () {
        yield* Ref.update(statCalls, (count) => count + 1);
        if (path !== watchedPath) {
          return yield* PlatformError.systemError({
            _tag: "NotFound",
            module: "FileSystem",
            method: "stat",
            description: "Unexpected path",
            pathOrDescriptor: path,
          });
        }
        const current = yield* Ref.get(file);
        if (current === undefined) {
          return yield* PlatformError.systemError({
            _tag: "NotFound",
            module: "FileSystem",
            method: "stat",
            description: "Missing sign-in file",
            pathOrDescriptor: path,
          });
        }
        return signInFileInfo(current);
      }),
    open: (path) =>
      Ref.update(openCalls, (count) => count + 1).pipe(
        Effect.andThen(
          Effect.die(new Error(`The sign-in watch opened ${path}; it may only stat it`)),
        ),
      ),
    readFile: (path) =>
      Ref.update(openCalls, (count) => count + 1).pipe(
        Effect.andThen(
          Effect.die(new Error(`The sign-in watch read ${path}; it may only stat it`)),
        ),
      ),
    readFileString: (path) =>
      Ref.update(openCalls, (count) => count + 1).pipe(
        Effect.andThen(
          Effect.die(new Error(`The sign-in watch read ${path}; it may only stat it`)),
        ),
      ),
  });
  const provider = yield* makeManagedServerProvider<TestSettings>({
    resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
    getSettings: Effect.succeed({ enabled: input.enabled }),
    streamSettings: Stream.empty,
    haveSettingsChanged: (previous, next) => previous.enabled !== next.enabled,
    initialSnapshot: () => Effect.succeed({ ...initialSnapshot, enabled: input.enabled }),
    checkProvider: Ref.updateAndGet(checkCalls, (count) => count + 1).pipe(
      Effect.tap((count) =>
        count === 1
          ? Deferred.succeed(initialCheckDone, undefined).pipe(Effect.ignore)
          : Effect.void,
      ),
      Effect.as({ ...refreshedSnapshot, enabled: input.enabled }),
    ),
    refreshInterval: "1 hour",
    signInFiles: [watchedPath],
  }).pipe(Effect.provideService(FileSystem.FileSystem, fileSystem));
  const passPoll = TestClock.adjust("30 seconds").pipe(Effect.andThen(Effect.yieldNow));
  return { provider, file, statCalls, openCalls, checkCalls, initialCheckDone, passPoll };
});

const enrichedSnapshotSecond: ServerProvider = {
  ...refreshedSnapshotSecond,
  checkedAt: "2026-04-10T00:00:04.000Z",
  models: [
    {
      slug: "gpt-5.4",
      name: "GPT-5.4",
      isCustom: false,
      capabilities: emptyCapabilities,
    },
  ],
};

describe("makeManagedServerProvider", () => {
  it.effect("checks a provider left in error again on its own, then stops", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const failedSnapshot: ServerProvider = {
          ...refreshedSnapshot,
          status: "error",
          auth: { status: "unknown" },
          message: "Could not load the model list.",
        };
        const checkCalls = yield* Ref.make(0);
        const initialCheckDone = yield* Deferred.make<void>();
        yield* makeManagedServerProvider<TestSettings>({
          resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
          getSettings: Effect.succeed({ enabled: true }),
          streamSettings: Stream.empty,
          haveSettingsChanged: (previous, next) => previous.enabled !== next.enabled,
          initialSnapshot: () => Effect.succeed(initialSnapshot),
          checkProvider: Ref.updateAndGet(checkCalls, (count) => count + 1).pipe(
            Effect.tap((count) =>
              count === 1
                ? Deferred.succeed(initialCheckDone, undefined).pipe(Effect.ignore)
                : Effect.void,
            ),
            Effect.as(failedSnapshot),
          ),
          refreshInterval: "5 minutes",
        });

        // Nobody is looking at provider status, and the plain wait is far off.
        yield* Deferred.await(initialCheckDone);
        yield* Effect.yieldNow;
        yield* TestClock.adjust("31 seconds");
        assert.strictEqual(yield* Ref.get(checkCalls), 2);
        yield* TestClock.adjust("2 minutes");
        assert.strictEqual(yield* Ref.get(checkCalls), 3);
        yield* TestClock.adjust("10 minutes");
        assert.strictEqual(yield* Ref.get(checkCalls), 4);
        // After the last one the plain rules apply, and those need someone looking.
        yield* TestClock.adjust("6 hours");
        assert.strictEqual(yield* Ref.get(checkCalls), 4);
      }),
    ).pipe(
      Effect.provide(Layer.mergeAll(layerNeverRunTest, TestClock.layer())),
      Effect.provideService(HostProcess.Environment, {}),
    ),
  );

  it.effect("starts the error checks over once a check succeeds", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const failedSnapshot: ServerProvider = {
          ...refreshedSnapshot,
          status: "error",
          auth: { status: "unknown" },
        };
        const checkCalls = yield* Ref.make(0);
        const initialCheckDone = yield* Deferred.make<void>();
        const provider = yield* makeManagedServerProvider<TestSettings>({
          resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
          getSettings: Effect.succeed({ enabled: true }),
          streamSettings: Stream.empty,
          haveSettingsChanged: (previous, next) => previous.enabled !== next.enabled,
          initialSnapshot: () => Effect.succeed(initialSnapshot),
          checkProvider: Ref.updateAndGet(checkCalls, (count) => count + 1).pipe(
            Effect.tap((count) =>
              count === 1
                ? Deferred.succeed(initialCheckDone, undefined).pipe(Effect.ignore)
                : Effect.void,
            ),
            // The first check fails; the one after it finds the provider ready.
            Effect.map((count) => (count === 1 ? failedSnapshot : refreshedSnapshot)),
          ),
          refreshInterval: "5 minutes",
        });

        yield* Deferred.await(initialCheckDone);
        yield* Effect.yieldNow;
        yield* TestClock.adjust("31 seconds");
        assert.strictEqual(yield* Ref.get(checkCalls), 2);
        assert.strictEqual((yield* provider.getSnapshot).status, "ready");
        // Ready, and nobody looking: no more checks.
        yield* TestClock.adjust("1 hour");
        assert.strictEqual(yield* Ref.get(checkCalls), 2);
      }),
    ).pipe(
      Effect.provide(Layer.mergeAll(layerNeverRunTest, TestClock.layer())),
      Effect.provideService(HostProcess.Environment, {}),
    ),
  );

  it.effect("finds a provider whose program was installed after the first check", () =>
    Effect.scoped(
      Effect.gen(function* () {
        // The first check ran before the program existed (a tool installed after the server
        // started); the next one finds it. Nobody is looking at provider status.
        const missing: ServerProvider = {
          ...refreshedSnapshot,
          installed: false,
          version: null,
          status: "error",
          auth: { status: "unknown" },
          message:
            "The program of this agent was not found on this computer. Check its name or path.",
        };
        const checkCalls = yield* Ref.make(0);
        const initialCheckDone = yield* Deferred.make<void>();
        const provider = yield* makeManagedServerProvider<TestSettings>({
          resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
          getSettings: Effect.succeed({ enabled: true }),
          streamSettings: Stream.empty,
          haveSettingsChanged: (previous, next) => previous.enabled !== next.enabled,
          initialSnapshot: () => Effect.succeed(initialSnapshot),
          checkProvider: Ref.updateAndGet(checkCalls, (count) => count + 1).pipe(
            Effect.tap((count) =>
              count === 1
                ? Deferred.succeed(initialCheckDone, undefined).pipe(Effect.ignore)
                : Effect.void,
            ),
            Effect.map((count) => (count < 3 ? missing : refreshedSnapshot)),
          ),
          refreshInterval: "5 minutes",
        });

        yield* Deferred.await(initialCheckDone);
        yield* Effect.yieldNow;
        yield* TestClock.adjust("31 seconds");
        assert.strictEqual(yield* Ref.get(checkCalls), 2);
        assert.strictEqual((yield* provider.getSnapshot).installed, false);
        yield* TestClock.adjust("2 minutes");
        assert.strictEqual(yield* Ref.get(checkCalls), 3);
        assert.strictEqual((yield* provider.getSnapshot).status, "ready");
        yield* TestClock.adjust("1 hour");
        assert.strictEqual(yield* Ref.get(checkCalls), 3);
      }),
    ).pipe(
      Effect.provide(Layer.mergeAll(layerNeverRunTest, TestClock.layer())),
      Effect.provideService(HostProcess.Environment, {}),
    ),
  );

  it.effect("stops periodic recovery checks once the snapshot is ready", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const checkCalls = yield* Ref.make(0);
        const releaseInitialCheck = yield* Deferred.make<void>();
        const failedSnapshot = { ...refreshedSnapshot, status: "error" as const };
        const provider = yield* makeManagedServerProvider<TestSettings>({
          resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
          getSettings: Effect.succeed({ enabled: true }),
          streamSettings: Stream.empty,
          haveSettingsChanged: (previous, next) => previous.enabled !== next.enabled,
          refreshOnInterval: (snapshot) => snapshot.status === "error",
          initialSnapshot: () => Effect.succeed(initialSnapshot),
          checkProvider: Deferred.await(releaseInitialCheck).pipe(
            Effect.andThen(Ref.updateAndGet(checkCalls, (count) => count + 1)),
            Effect.map((count) => (count === 1 ? failedSnapshot : refreshedSnapshot)),
          ),
          refreshInterval: "1 second",
        });
        const updates = yield* provider.streamChanges.pipe(
          Stream.take(2),
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* Effect.yieldNow;
        yield* Deferred.succeed(releaseInitialCheck, undefined);
        yield* TestClock.adjust("1 second");
        assert.deepStrictEqual(Array.from(yield* Fiber.join(updates)), [
          failedSnapshot,
          refreshedSnapshot,
        ]);
        yield* TestClock.adjust("3 seconds");
        assert.strictEqual(yield* Ref.get(checkCalls), 2);
      }),
    ).pipe(Effect.provide(Layer.mergeAll(layerAlwaysRunTest, TestClock.layer()))),
  );
  it.effect("a check asked for while the first one is held back is not made twice", () =>
    Effect.gen(function* () {
      const ready = yield* Deferred.make<void>();
      const checks = yield* Ref.make(0);
      const provider = yield* makeManagedServerProvider<TestSettings>({
        resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
        getSettings: Effect.succeed({ enabled: true }),
        streamSettings: Stream.empty,
        haveSettingsChanged: () => false,
        initialSnapshot: () => Effect.succeed(initialSnapshot),
        checkProvider: Ref.update(checks, (count) => count + 1).pipe(Effect.as(refreshedSnapshot)),
        refreshInterval: "1 hour",
      }).pipe(
        Effect.provide(
          layerProviderHost({ runBackgroundWork: true, initialProbeReady: Deferred.await(ready) }),
        ),
      );
      assert.deepStrictEqual(yield* provider.refresh, refreshedSnapshot);
      yield* Deferred.succeed(ready, undefined);
      yield* TestClock.adjust("1 minute");
      assert.strictEqual(yield* Ref.get(checks), 1);
    }).pipe(Effect.scoped),
  );
  it.effect("a check asked for while the first one is held back is not made twice", () =>
    Effect.gen(function* () {
      const ready = yield* Deferred.make<void>();
      const checks = yield* Ref.make(0);
      const provider = yield* makeManagedServerProvider<TestSettings>({
        resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
        getSettings: Effect.succeed({ enabled: true }),
        streamSettings: Stream.empty,
        haveSettingsChanged: () => false,
        initialSnapshot: () => Effect.succeed(initialSnapshot),
        checkProvider: Ref.update(checks, (count) => count + 1).pipe(Effect.as(refreshedSnapshot)),
        refreshInterval: "1 hour",
      }).pipe(
        Effect.provide(
          layerProviderHost({ runBackgroundWork: true, initialProbeReady: Deferred.await(ready) }),
        ),
      );
      assert.deepStrictEqual(yield* provider.refresh, refreshedSnapshot);
      yield* Deferred.succeed(ready, undefined);
      yield* TestClock.adjust("1 minute");
      assert.strictEqual(yield* Ref.get(checks), 1);
    }).pipe(Effect.scoped),
  );
  it.effect(
    "runs the initial provider check in the background and streams the refreshed snapshot",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const checkCalls = yield* Ref.make(0);
          const releaseCheck = yield* Deferred.make<void>();
          const provider = yield* makeManagedServerProvider<TestSettings>({
            resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
            getSettings: Effect.succeed({ enabled: true }),
            streamSettings: Stream.empty,
            haveSettingsChanged: (previous, next) => previous.enabled !== next.enabled,
            initialSnapshot: () => Effect.succeed(initialSnapshot),
            checkProvider: Ref.update(checkCalls, (count) => count + 1).pipe(
              Effect.flatMap(() => Deferred.await(releaseCheck)),
              Effect.as(refreshedSnapshot),
            ),
            refreshInterval: "1 hour",
          });

          const initial = yield* provider.getSnapshot;
          assert.deepStrictEqual(initial, { ...initialSnapshot, refreshing: true });

          const updatesFiber = yield* Stream.take(provider.streamChanges, 1).pipe(
            Stream.runCollect,
            Effect.forkChild,
          );
          yield* Effect.yieldNow;
          assert.strictEqual(yield* Ref.get(checkCalls), 1);

          yield* Deferred.succeed(releaseCheck, undefined);

          const updates = Array.from(yield* Fiber.join(updatesFiber));
          const latest = yield* provider.getSnapshot;

          assert.deepStrictEqual(updates, [refreshedSnapshot]);
          assert.deepStrictEqual(latest, refreshedSnapshot);
          assert.strictEqual(yield* Ref.get(checkCalls), 1);
        }),
      ).pipe(Effect.provide(layerAlwaysRunTest)),
  );

  it.effect("does not enrich a disabled provider's snapshot", () =>
    Effect.scoped(
      Effect.gen(function* () {
        let enrichmentCalls = 0;
        const provider = yield* makeManagedServerProvider<TestSettings>({
          resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
          getSettings: Effect.succeed({ enabled: false }),
          streamSettings: Stream.empty,
          haveSettingsChanged: (previous, next) => previous.enabled !== next.enabled,
          refreshOnInterval: false,
          initialSnapshot: () => Effect.succeed({ ...initialSnapshot, enabled: false }),
          checkProvider: Effect.succeed({ ...refreshedSnapshot, enabled: false }),
          enrichSnapshot: () => {
            enrichmentCalls += 1;
            return Effect.void;
          },
        });

        yield* provider.refresh;

        assert.strictEqual(enrichmentCalls, 0);
      }),
    ).pipe(Effect.provide(layerAlwaysRunTest)),
  );

  it.effect("skips periodic provider refreshes without foreground provider-status demand", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const checkCalls = yield* Ref.make(0);
        const initialCheckDone = yield* Deferred.make<void>();
        yield* makeManagedServerProvider<TestSettings>({
          resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
          getSettings: Effect.succeed({ enabled: true }),
          streamSettings: Stream.empty,
          haveSettingsChanged: (previous, next) => previous.enabled !== next.enabled,
          initialSnapshot: () => Effect.succeed(initialSnapshot),
          checkProvider: Ref.updateAndGet(checkCalls, (count) => count + 1).pipe(
            Effect.tap((count) =>
              count === 1
                ? Deferred.succeed(initialCheckDone, undefined).pipe(Effect.ignore)
                : Effect.void,
            ),
            Effect.as(refreshedSnapshot),
          ),
          refreshInterval: "1 second",
        });

        yield* Deferred.await(initialCheckDone);
        yield* TestClock.adjust("1 second");
        yield* Effect.yieldNow;

        assert.strictEqual(yield* Ref.get(checkCalls), 1);
      }),
    ).pipe(Effect.provide(Layer.mergeAll(layerNeverRunTest, TestClock.layer()))),
  );

  it.effect("makes a check nobody was there for soon after someone is back", () =>
    Effect.gen(function* () {
      const inFront = yield* Ref.make(true);
      let calls = 0;
      yield* makeManagedServerProvider<TestSettings>({
        resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
        getSettings: Effect.succeed({ enabled: true }),
        streamSettings: Stream.empty,
        haveSettingsChanged: () => false,
        initialSnapshot: () => Effect.succeed(initialSnapshot),
        checkProvider: Effect.sync(() => {
          calls++;
          return refreshedSnapshot;
        }),
        refreshInterval: "5 minutes",
      }).pipe(Effect.provide(layerProviderHost({ runBackgroundWork: Ref.get(inFront) })));

      // Checks that find nothing new come up to 30 minutes apart.
      yield* TestClock.adjust("2 hours");
      const whileInFront = calls;
      yield* Ref.set(inFront, false);
      yield* TestClock.adjust("3 hours");
      assert.strictEqual(calls, whileInFront);

      yield* Ref.set(inFront, true);
      yield* TestClock.adjust("30 seconds");
      assert.strictEqual(calls, whileInFront + 1);
      yield* TestClock.adjust("4 minutes");
      assert.strictEqual(calls, whileInFront + 1);
    }).pipe(Effect.scoped, Effect.provideService(HostProcess.Environment, {})),
  );

  const outageFixture = Effect.fnUntraced(function* (input: {
    readonly answers: ReadonlyArray<ServerProvider>;
    readonly online: Ref.Ref<boolean>;
    readonly isVersionTooOld?: (version: string) => boolean;
    readonly refreshInterval?: "1 minute" | 0;
  }) {
    const calls = yield* Ref.make(0);
    const provider = yield* makeManagedServerProvider<TestSettings>({
      resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
      getSettings: Effect.succeed({ enabled: true }),
      streamSettings: Stream.empty,
      haveSettingsChanged: () => false,
      initialSnapshot: () => Effect.succeed(initialSnapshot),
      checkProvider: Ref.getAndUpdate(calls, (count) => count + 1).pipe(
        Effect.map((count) => input.answers[Math.min(count, input.answers.length - 1)]!),
      ),
      refreshInterval: input.refreshInterval ?? 0,
      ...(input.isVersionTooOld ? { isVersionTooOld: input.isVersionTooOld } : {}),
    }).pipe(
      Effect.provide(
        layerProviderHost({
          runBackgroundWork: false,
          internetReachable: Ref.get(input.online),
        }),
      ),
    );
    return { provider, calls };
  });

  const signedOutSnapshot: ServerProvider = {
    ...refreshedSnapshot,
    status: "error",
    auth: { status: "unauthenticated" },
    checkedAt: "2026-04-10T00:10:00.000Z",
    message: "Codex is signed out.",
  };

  it.effect("ends the first check while offline and retries when the connection returns", () =>
    Effect.gen(function* () {
      const online = yield* Ref.make(false);
      const { provider, calls } = yield* outageFixture({
        online,
        answers: [
          { ...initialSnapshot, version: "2.0.0", refreshing: true, message: "Could not start." },
          enrichedSnapshot,
        ],
      });
      yield* TestClock.adjust("30 seconds");
      const checked = yield* provider.getSnapshot;
      assert.strictEqual(checked.message, NO_INTERNET_MESSAGE);
      assert.isNotTrue(checked.refreshing);
      assert.strictEqual(yield* Ref.get(calls), 1);
      yield* Ref.set(online, true);
      yield* TestClock.adjust(INTERNET_RECHECK_MS);
      assert.deepStrictEqual(yield* provider.getSnapshot, enrichedSnapshot);
    }).pipe(Effect.scoped),
  );

  it.effect("keeps the update instructions when the program is too old and offline", () =>
    Effect.gen(function* () {
      const outdated = {
        ...initialSnapshot,
        status: "error" as const,
        version: "1.0.0",
        message: "Update the program in Settings.",
      };
      const { provider } = yield* outageFixture({
        online: yield* Ref.make(false),
        answers: [outdated],
        isVersionTooOld: (version) => version === "1.0.0",
      });
      yield* TestClock.adjust("1 second");
      assert.deepStrictEqual(yield* provider.getSnapshot, outdated);
    }).pipe(Effect.scoped),
  );

  it.effect("keeps the account and models through an outage, then checks again", () =>
    Effect.gen(function* () {
      const online = yield* Ref.make(true);
      const { provider, calls } = yield* outageFixture({
        online,
        answers: [enrichedSnapshot, signedOutSnapshot, enrichedSnapshot],
      });
      yield* TestClock.adjust("1 second");
      assert.strictEqual((yield* provider.getSnapshot).status, "ready");

      yield* Ref.set(online, false);
      const held = yield* provider.refresh;
      assert.deepStrictEqual(held, {
        ...enrichedSnapshot,
        status: "warning",
        checkedAt: signedOutSnapshot.checkedAt,
        message: NO_INTERNET_MESSAGE,
      });

      // No agent program starts while the internet is out.
      yield* TestClock.adjust("30 minutes");
      assert.strictEqual(yield* Ref.get(calls), 2);

      yield* Ref.set(online, true);
      yield* TestClock.adjust(INTERNET_RECHECK_MS);
      assert.strictEqual(yield* Ref.get(calls), 3);
      assert.deepStrictEqual(yield* provider.getSnapshot, enrichedSnapshot);

      // Back on the usual timers, which this provider has turned off.
      yield* TestClock.adjust("30 minutes");
      assert.strictEqual(yield* Ref.get(calls), 3);
    }).pipe(Effect.scoped, Effect.provideService(HostProcess.Environment, {})),
  );

  it.effect("believes a sign-out found with a working connection, and once it is back", () =>
    Effect.gen(function* () {
      const online = yield* Ref.make(true);
      const { provider } = yield* outageFixture({
        online,
        answers: [refreshedSnapshot, signedOutSnapshot],
      });
      yield* TestClock.adjust("1 second");
      assert.deepStrictEqual(yield* provider.refresh, signedOutSnapshot);

      yield* Ref.set(online, false);
      const offline = yield* provider.refresh;
      // Signed out before the outage: nothing working to keep, and no new claim either.
      assert.deepStrictEqual(offline.auth, { status: "unknown" });
      assert.strictEqual(offline.message, NO_INTERNET_MESSAGE);

      yield* Ref.set(online, true);
      yield* TestClock.adjust(INTERNET_RECHECK_MS);
      assert.deepStrictEqual(yield* provider.getSnapshot, signedOutSnapshot);
    }).pipe(Effect.scoped),
  );

  it.effect("disables periodic provider refreshes when the explicit interval is zero", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const checkCalls = yield* Ref.make(0);
        const initialCheckDone = yield* Deferred.make<void>();
        yield* makeManagedServerProvider<TestSettings>({
          resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
          getSettings: Effect.succeed({ enabled: true }),
          streamSettings: Stream.empty,
          haveSettingsChanged: (previous, next) => previous.enabled !== next.enabled,
          initialSnapshot: () => Effect.succeed(initialSnapshot),
          checkProvider: Ref.updateAndGet(checkCalls, (count) => count + 1).pipe(
            Effect.tap(() => Deferred.succeed(initialCheckDone, undefined).pipe(Effect.ignore)),
            Effect.as(refreshedSnapshot),
          ),
          refreshInterval: 0,
        });

        yield* Deferred.await(initialCheckDone);
        yield* TestClock.adjust("5 minutes");
        yield* Effect.yieldNow;

        assert.strictEqual(yield* Ref.get(checkCalls), 1);
      }),
    ).pipe(Effect.provide(Layer.mergeAll(layerAlwaysRunTest, TestClock.layer()))),
  );

  it.effect("keeps manual refresh when interval refresh is disabled", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const checkCalls = yield* Ref.make(0);
        const initialCheckDone = yield* Deferred.make<void>();
        const provider = yield* makeManagedServerProvider<TestSettings>({
          resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
          getSettings: Effect.succeed({ enabled: true }),
          streamSettings: Stream.empty,
          haveSettingsChanged: (previous, next) => previous.enabled !== next.enabled,
          initialSnapshot: () => Effect.succeed(initialSnapshot),
          checkProvider: Ref.updateAndGet(checkCalls, (count) => count + 1).pipe(
            Effect.tap((count) =>
              count === 1
                ? Deferred.succeed(initialCheckDone, undefined).pipe(Effect.ignore)
                : Effect.void,
            ),
            Effect.as(refreshedSnapshot),
          ),
          refreshInterval: "1 second",
          refreshOnInterval: false,
        });

        yield* Deferred.await(initialCheckDone);
        yield* TestClock.adjust("5 minutes");
        yield* Effect.yieldNow;
        assert.strictEqual(yield* Ref.get(checkCalls), 1);

        yield* provider.refresh;
        assert.strictEqual(yield* Ref.get(checkCalls), 2);
      }),
    ).pipe(Effect.provide(Layer.mergeAll(layerAlwaysRunTest, TestClock.layer()))),
  );

  it.effect("wakes a sleeping provider refresh loop when its interval changes", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const initialServerSettings = {
          ...DEFAULT_SERVER_SETTINGS,
          providerHealthRefreshInterval: Duration.hours(1),
        };
        const serverSettingsRef = yield* Ref.make(initialServerSettings);
        const serverSettingsChanges = yield* PubSub.unbounded<typeof initialServerSettings>();
        const hostSettings: ProviderHost.ProviderHost["Service"]["settings"] = {
          get: Ref.get(serverSettingsRef),
          withSnapshot: (use) => Ref.get(serverSettingsRef).pipe(Effect.flatMap(use)),
          changes: Stream.empty,
          subscribe: PubSub.subscribe(serverSettingsChanges).pipe(
            Effect.map((subscription) => Stream.fromSubscription(subscription)),
          ),
        };
        const checkCalls = yield* Ref.make(0);
        const initialCheckDone = yield* Deferred.make<void>();
        const periodicCheckDone = yield* Deferred.make<void>();

        yield* makeManagedServerProvider<TestSettings>({
          resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
          getSettings: Effect.succeed({ enabled: true }),
          streamSettings: Stream.empty,
          haveSettingsChanged: (previous, next) => previous.enabled !== next.enabled,
          initialSnapshot: () => Effect.succeed(initialSnapshot),
          checkProvider: Ref.updateAndGet(checkCalls, (count) => count + 1).pipe(
            Effect.tap((count) =>
              count === 1
                ? Deferred.succeed(initialCheckDone, undefined).pipe(Effect.ignore)
                : Deferred.succeed(periodicCheckDone, undefined).pipe(Effect.ignore),
            ),
            Effect.as(refreshedSnapshot),
          ),
        }).pipe(
          Effect.provide(layerProviderHost({ runBackgroundWork: true, settings: hostSettings })),
        );

        yield* Deferred.await(initialCheckDone);
        const nextServerSettings = {
          ...initialServerSettings,
          providerHealthRefreshInterval: Duration.seconds(1),
        };
        yield* Ref.set(serverSettingsRef, nextServerSettings);
        yield* PubSub.publish(serverSettingsChanges, nextServerSettings);
        yield* Effect.yieldNow;

        yield* TestClock.adjust("999 millis");
        assert.strictEqual(yield* Ref.get(checkCalls), 1);
        yield* TestClock.adjust("1 millis");
        yield* Deferred.await(periodicCheckDone);
        assert.strictEqual(yield* Ref.get(checkCalls), 2);
      }),
    ).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    "waits longer between periodic checks that find nothing new, and resumes on a change or a manual refresh",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const checkCalls = yield* Ref.make(0);
          const message = yield* Ref.make("same");
          const provider = yield* makeManagedServerProvider<TestSettings>({
            resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
            getSettings: Effect.succeed({ enabled: true }),
            streamSettings: Stream.empty,
            haveSettingsChanged: (previous, next) => previous.enabled !== next.enabled,
            initialSnapshot: () => Effect.succeed(initialSnapshot),
            // Each check is read at a new time; only what it found counts.
            checkProvider: Effect.gen(function* () {
              const count = yield* Ref.updateAndGet(checkCalls, (calls) => calls + 1);
              return {
                ...refreshedSnapshot,
                checkedAt: `2026-04-10T00:00:${String(count).padStart(2, "0")}.000Z`,
                message: yield* Ref.get(message),
              };
            }),
            refreshInterval: Duration.seconds(10),
          }).pipe(Effect.provide(layerProviderHost({ runBackgroundWork: true })));
          const calls = Ref.get(checkCalls);
          const pass = (duration: Duration.Input) =>
            TestClock.adjust(duration).pipe(Effect.andThen(Effect.yieldNow));

          yield* Effect.yieldNow;
          assert.strictEqual(yield* calls, 1);
          // Nothing changes after the first check, so the waits grow: 1, 2, 4,
          // then 6 intervals at most.
          yield* pass("10 seconds");
          assert.strictEqual(yield* calls, 2);
          yield* pass("19 seconds");
          assert.strictEqual(yield* calls, 2);
          yield* pass("1 second");
          assert.strictEqual(yield* calls, 3);
          yield* pass("39 seconds");
          assert.strictEqual(yield* calls, 3);
          yield* pass("1 second");
          assert.strictEqual(yield* calls, 4);
          yield* pass("59 seconds");
          assert.strictEqual(yield* calls, 4);
          yield* pass("1 second");
          assert.strictEqual(yield* calls, 5);
          yield* pass("60 seconds");
          assert.strictEqual(yield* calls, 6);

          // A check that finds something new goes back to one interval.
          yield* Ref.set(message, "changed");
          yield* pass("60 seconds");
          assert.strictEqual(yield* calls, 7);
          yield* pass("10 seconds");
          assert.strictEqual(yield* calls, 8);

          // Quiet again (a 20 s wait). A live usage-limits tick must not reset
          // unchanged backoff and force periodic CLI probes back to the plain interval.
          yield* pass("5 seconds");
          yield* provider.applyUsageLimits({
            checkedAt: "2026-04-10T00:05:00.000Z",
            windows: [{ id: "session", kind: "session", label: "Session", usedPercent: 12 }],
          });
          yield* pass("14 seconds");
          assert.strictEqual(yield* calls, 8);
          yield* pass("1 second");
          assert.strictEqual(yield* calls, 9);

          // A manual refresh restarts the plain interval.
          yield* pass("5 seconds");
          yield* provider.refresh;
          assert.strictEqual(yield* calls, 10);
          yield* pass("9 seconds");
          assert.strictEqual(yield* calls, 10);
          yield* pass("1 second");
          assert.strictEqual(yield* calls, 11);
        }),
      ).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("reruns the provider check when streamed settings change", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const settingsRef = yield* Ref.make<TestSettings>({ enabled: true });
        const settingsChanges = yield* PubSub.unbounded<TestSettings>();
        const checkCalls = yield* Ref.make(0);
        const releaseInitialCheck = yield* Deferred.make<void>();
        const releaseSettingsCheck = yield* Deferred.make<void>();
        const provider = yield* makeManagedServerProvider<TestSettings>({
          resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
          getSettings: Ref.get(settingsRef),
          streamSettings: Stream.fromPubSub(settingsChanges),
          haveSettingsChanged: (previous, next) => previous.enabled !== next.enabled,
          initialSnapshot: () => Effect.succeed(initialSnapshot),
          checkProvider: Ref.updateAndGet(checkCalls, (count) => count + 1).pipe(
            Effect.flatMap((count) =>
              count === 1
                ? Deferred.await(releaseInitialCheck).pipe(Effect.as(refreshedSnapshot))
                : Deferred.await(releaseSettingsCheck).pipe(Effect.as(refreshedSnapshotSecond)),
            ),
          ),
          refreshInterval: "1 hour",
        });

        const updatesFiber = yield* Stream.take(provider.streamChanges, 2).pipe(
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* Effect.yieldNow;

        yield* Deferred.succeed(releaseInitialCheck, undefined);
        yield* Ref.set(settingsRef, { enabled: false });
        yield* PubSub.publish(settingsChanges, { enabled: false });
        yield* Deferred.succeed(releaseSettingsCheck, undefined);

        const updates = Array.from(yield* Fiber.join(updatesFiber));
        const latest = yield* provider.getSnapshot;

        assert.deepStrictEqual(updates, [refreshedSnapshot, refreshedSnapshotSecond]);
        assert.deepStrictEqual(latest, refreshedSnapshotSecond);
        assert.strictEqual(yield* Ref.get(checkCalls), 2);
      }),
    ).pipe(Effect.provide(layerAlwaysRunTest)),
  );

  it.effect("can update settings and disable periodic checks without probing again", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const settingsChanges = yield* PubSub.unbounded<TestSettings>();
        const checkCalls = yield* Ref.make(0);
        const initialCheckDone = yield* Deferred.make<void>();
        const enrichmentCalls = yield* Ref.make(0);
        yield* makeManagedServerProvider<TestSettings>({
          resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
          getSettings: Effect.succeed({ enabled: true }),
          streamSettings: Stream.fromPubSub(settingsChanges),
          haveSettingsChanged: (previous, next) => previous.enabled !== next.enabled,
          checkProviderOnSettingsChange: () => false,
          refreshOnInterval: false,
          initialSnapshot: () => Effect.succeed(initialSnapshot),
          checkProvider: Ref.updateAndGet(checkCalls, (count) => count + 1).pipe(
            Effect.tap(() => Deferred.succeed(initialCheckDone, undefined).pipe(Effect.ignore)),
            Effect.as(refreshedSnapshot),
          ),
          enrichSnapshot: () => Ref.update(enrichmentCalls, (count) => count + 1),
          refreshInterval: "1 second",
        });

        yield* Deferred.await(initialCheckDone);
        yield* PubSub.publish(settingsChanges, { enabled: false });
        yield* Effect.yieldNow;
        yield* TestClock.adjust("1 second");
        yield* Effect.yieldNow;

        assert.strictEqual(yield* Ref.get(checkCalls), 1);
        assert.strictEqual(yield* Ref.get(enrichmentCalls), 2);
      }),
    ).pipe(Effect.provide(Layer.mergeAll(layerAlwaysRunTest, TestClock.layer()))),
  );

  it.effect("streams supplemental snapshot updates after the base provider check completes", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const releaseEnrichment = yield* Deferred.make<void>();
        const releaseCheck = yield* Deferred.make<void>();
        const provider = yield* makeManagedServerProvider<TestSettings>({
          resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
          getSettings: Effect.succeed({ enabled: true }),
          streamSettings: Stream.empty,
          haveSettingsChanged: (previous, next) => previous.enabled !== next.enabled,
          initialSnapshot: () => Effect.succeed(initialSnapshot),
          checkProvider: Deferred.await(releaseCheck).pipe(Effect.as(refreshedSnapshot)),
          enrichSnapshot: ({ publishSnapshot }) =>
            Deferred.await(releaseEnrichment).pipe(
              Effect.flatMap(() => publishSnapshot(enrichedSnapshot)),
            ),
          refreshInterval: "1 hour",
        });

        const updatesFiber = yield* Stream.take(provider.streamChanges, 2).pipe(
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* Effect.yieldNow;

        yield* Deferred.succeed(releaseCheck, undefined);

        yield* Deferred.succeed(releaseEnrichment, undefined);

        const updates = Array.from(yield* Fiber.join(updatesFiber));
        const latest = yield* provider.getSnapshot;

        assert.deepStrictEqual(updates, [refreshedSnapshot, enrichedSnapshot]);
        assert.deepStrictEqual(latest, enrichedSnapshot);
      }),
    ).pipe(Effect.provide(layerAlwaysRunTest)),
  );

  it.effect("ignores stale enrichment callbacks after a newer refresh advances generation", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const publishCallbacks: Array<(snapshot: ServerProvider) => Effect.Effect<void>> = [];
        const refreshCount = yield* Ref.make(0);
        const firstCallbackReady = yield* Deferred.make<void>();
        const secondCallbackReady = yield* Deferred.make<void>();
        const allowFirstRefresh = yield* Deferred.make<void>();
        const provider = yield* makeManagedServerProvider<TestSettings>({
          resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
          getSettings: Effect.succeed({ enabled: true }),
          streamSettings: Stream.empty,
          haveSettingsChanged: (previous, next) => previous.enabled !== next.enabled,
          initialSnapshot: () => Effect.succeed(initialSnapshot),
          checkProvider: Ref.updateAndGet(refreshCount, (count) => count + 1).pipe(
            Effect.flatMap((count) =>
              count === 1
                ? Deferred.await(allowFirstRefresh).pipe(Effect.as(refreshedSnapshot))
                : Effect.succeed(refreshedSnapshotSecond),
            ),
          ),
          enrichSnapshot: ({ publishSnapshot }) =>
            Effect.gen(function* () {
              publishCallbacks.push(publishSnapshot);
              if (publishCallbacks.length === 1) {
                yield* Deferred.succeed(firstCallbackReady, undefined).pipe(Effect.ignore);
              } else if (publishCallbacks.length === 2) {
                yield* Deferred.succeed(secondCallbackReady, undefined).pipe(Effect.ignore);
              }
            }),
          refreshInterval: "1 hour",
        });

        const updatesFiber = yield* Stream.take(provider.streamChanges, 3).pipe(
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* Effect.yieldNow;

        yield* Deferred.succeed(allowFirstRefresh, undefined);
        yield* Deferred.await(firstCallbackReady);

        yield* provider.refresh;
        yield* Deferred.await(secondCallbackReady);

        yield* publishCallbacks[0]!(enrichedSnapshot);
        yield* publishCallbacks[1]!(enrichedSnapshotSecond);

        const updates = Array.from(yield* Fiber.join(updatesFiber));
        const latest = yield* provider.getSnapshot;

        assert.deepStrictEqual(updates, [
          refreshedSnapshot,
          refreshedSnapshotSecond,
          enrichedSnapshotSecond,
        ]);
        assert.deepStrictEqual(latest, enrichedSnapshotSecond);
      }),
    ).pipe(Effect.provide(layerAlwaysRunTest)),
  );

  it.effect("applies runtime usage updates onto the published snapshot", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const provider = yield* makeManagedServerProvider<TestSettings>({
          resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
          getSettings: Effect.succeed({ enabled: true }),
          streamSettings: Stream.empty,
          haveSettingsChanged: (previous, next) => previous.enabled !== next.enabled,
          initialSnapshot: () => Effect.succeed(initialSnapshot),
          checkProvider: Effect.succeed({
            ...refreshedSnapshot,
            usageLimits: {
              checkedAt: "2026-04-10T00:00:01.000Z",
              windows: [
                { id: "five_hour", kind: "session", label: "Session", usedPercent: 10 },
                {
                  id: "seven_day",
                  kind: "weekly",
                  label: "Weekly",
                  usedPercent: 20,
                  resetsAt: "2026-04-17T00:00:00.000Z",
                },
              ],
            },
          } satisfies ServerProvider),
          refreshInterval: "1 hour",
        });
        yield* Stream.take(provider.streamChanges, 1).pipe(Stream.runDrain);

        const updatesFiber = yield* Stream.take(provider.streamChanges, 1).pipe(
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* Effect.yieldNow;

        // Percent-only weekly update: keeps the probe's reset time.
        yield* provider.applyUsageLimits({
          checkedAt: "2026-04-10T00:05:00.000Z",
          windows: [{ id: "seven_day", kind: "weekly", label: "Weekly", usedPercent: 25 }],
        });
        // No windows: nothing to merge, nothing published.
        yield* provider.applyUsageLimits({ checkedAt: "2026-04-10T00:06:00.000Z", windows: [] });

        const [update] = Array.from(yield* Fiber.join(updatesFiber));
        assert.deepStrictEqual(update?.usageLimits, {
          checkedAt: "2026-04-10T00:05:00.000Z",
          windows: [
            { id: "five_hour", kind: "session", label: "Session", usedPercent: 10 },
            {
              id: "seven_day",
              kind: "weekly",
              label: "Weekly",
              usedPercent: 25,
              resetsAt: "2026-04-17T00:00:00.000Z",
            },
          ],
        });
        assert.deepStrictEqual(yield* provider.getSnapshot, update);
      }),
    ).pipe(Effect.provide(layerAlwaysRunTest)),
  );

  it.effect("accepts fresh limits after the computer's clock is set back", () =>
    Effect.gen(function* () {
      const usage = yield* Ref.make(100);
      const provider = yield* makeManagedServerProvider<TestSettings>({
        resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
        getSettings: Effect.succeed({ enabled: true }),
        streamSettings: Stream.empty,
        haveSettingsChanged: () => false,
        initialSnapshot: () => Effect.succeed(initialSnapshot),
        checkProvider: Effect.gen(function* () {
          const checkedAt = DateTime.formatIso(yield* DateTime.now);
          const usedPercent = yield* Ref.get(usage);
          return {
            ...refreshedSnapshot,
            checkedAt,
            usageLimits: {
              checkedAt,
              windows: [{ id: "seven_day", kind: "weekly" as const, label: "Weekly", usedPercent }],
            },
          };
        }),
      });
      yield* TestClock.setTime(3_600_000);
      assert.strictEqual((yield* provider.refresh).usageLimits?.windows[0]?.usedPercent, 100);
      yield* TestClock.setTime(0);
      yield* Ref.set(usage, 3);
      assert.strictEqual((yield* provider.refresh).usageLimits?.windows[0]?.usedPercent, 3);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(layerNeverRunTest, TestClock.layer()))),
  );

  it.effect("keeps every limit when a reply reports some of them during the first check", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const release = yield* Deferred.make<void>();
        const window = (id: string, usedPercent: number) =>
          ({ id, kind: "weekly", label: id, usedPercent }) as const;
        const provider = yield* makeManagedServerProvider<TestSettings>({
          resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
          getSettings: Effect.succeed({ enabled: true }),
          streamSettings: Stream.empty,
          haveSettingsChanged: (previous, next) => previous.enabled !== next.enabled,
          initialSnapshot: () => Effect.succeed(initialSnapshot),
          // The check is dated by its start, before the reply below.
          checkProvider: Deferred.await(release).pipe(
            Effect.as({
              ...refreshedSnapshot,
              usageLimits: {
                checkedAt: "2026-04-10T00:00:01.000Z",
                windows: [window("seven_day", 20), window("seven_day_fable", 80)],
              },
            } satisfies ServerProvider),
          ),
          refreshInterval: "1 hour",
        });
        const changes = yield* Stream.take(provider.streamChanges, 2).pipe(
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* Effect.yieldNow;
        yield* provider.applyUsageLimits({
          checkedAt: "2026-04-10T00:00:05.000Z",
          windows: [window("seven_day", 21)],
        });
        yield* Deferred.succeed(release, undefined);
        const [, checked] = Array.from(yield* Fiber.join(changes));
        assert.deepStrictEqual(checked?.usageLimits, {
          checkedAt: "2026-04-10T00:00:05.000Z",
          windows: [window("seven_day", 21), window("seven_day_fable", 80)],
        });
      }),
    ).pipe(Effect.provide(layerAlwaysRunTest)),
  );

  it.effect(
    "publishes status before quota, preserves it through refresh, and clears signed-out quota",
    () =>
      Effect.gen(function* () {
        const first = yield* Deferred.make<void>();
        const second = yield* Deferred.make<void>();
        const started = yield* Deferred.make<void>();
        const calls = yield* Ref.make(0);
        const limits = {
          checkedAt: "2026-04-10T00:01:00.000Z",
          windows: [{ id: "budget", kind: "other", label: "Console", usedPercent: 90 }],
        } as const;
        const provider = yield* makeManagedServerProvider<TestSettings>({
          resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
          getSettings: Effect.succeed({ enabled: true }),
          streamSettings: Stream.empty,
          haveSettingsChanged: () => false,
          initialSnapshot: () => Effect.succeed(initialSnapshot),
          checkProvider: Effect.succeed(refreshedSnapshot),
          checkUsageLimits: Effect.gen(function* () {
            const call = yield* Ref.updateAndGet(calls, (n) => n + 1);
            if (call === 1) return yield* Deferred.await(first).pipe(Effect.as(limits));
            yield* Deferred.succeed(started, undefined);
            return yield* Deferred.await(second).pipe(
              Effect.as({
                checkedAt: "2026-04-10T00:02:00.000Z",
                windows: [],
                unavailable: { reason: "unsupported" as const },
              }),
            );
          }),
          // A failed advisory must not cancel the independent quota read.
          enrichSnapshot: () => Effect.die("fixture-only advisory failure"),
          refreshInterval: "1 hour",
        });
        yield* provider.streamChanges.pipe(Stream.take(1), Stream.runDrain);
        assert.strictEqual((yield* provider.getSnapshot).status, "ready");
        assert.isUndefined((yield* provider.getSnapshot).usageLimits);
        const quota = yield* provider.streamChanges.pipe(
          Stream.filter((s) => s.usageLimits !== undefined),
          Stream.take(1),
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* Effect.yieldNow;
        yield* Deferred.succeed(first, undefined);
        yield* Fiber.join(quota);
        assert.deepStrictEqual((yield* provider.getSnapshot).usageLimits, limits);
        const refreshed = yield* provider.refresh;
        assert.deepStrictEqual(refreshed.usageLimits, limits);
        yield* Deferred.await(started);
        const signedOut = yield* provider.streamChanges.pipe(
          Stream.filter((s) => s.usageLimits?.unavailable?.reason === "unsupported"),
          Stream.take(1),
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* Effect.yieldNow;
        yield* Deferred.succeed(second, undefined);
        yield* Fiber.join(signedOut);
        assert.deepStrictEqual((yield* provider.getSnapshot).usageLimits?.windows, []);
      }).pipe(Effect.scoped, Effect.provide(layerAlwaysRunTest)),
  );

  it.effect(
    "drops the previous account's quota on sign-out and keeps it through an unknown check",
    () =>
      Effect.gen(function* () {
        const authStatus = yield* Ref.make<"authenticated" | "unauthenticated" | "unknown">(
          "authenticated",
        );
        const limits = {
          checkedAt: "2026-04-10T00:01:00.000Z",
          windows: [{ id: "budget", kind: "other", label: "Console", usedPercent: 90 }],
        } as const;
        const provider = yield* makeManagedServerProvider<TestSettings>({
          resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
          getSettings: Effect.succeed({ enabled: true }),
          streamSettings: Stream.empty,
          haveSettingsChanged: () => false,
          initialSnapshot: () => Effect.succeed(initialSnapshot),
          checkProvider: Ref.get(authStatus).pipe(
            Effect.map((status) => ({ ...refreshedSnapshot, auth: { status } })),
          ),
          // Like Grok: no reading while signed out.
          checkUsageLimits: Ref.get(authStatus).pipe(
            Effect.map((status) => (status === "authenticated" ? limits : undefined)),
          ),
          refreshInterval: "1 hour",
        });
        yield* provider.refresh;
        assert.deepStrictEqual((yield* provider.refreshUsageLimits!).usageLimits, limits);

        yield* Ref.set(authStatus, "unknown");
        assert.deepStrictEqual((yield* provider.refresh).usageLimits, limits);

        yield* Ref.set(authStatus, "authenticated");
        yield* provider.refresh;
        yield* Ref.set(authStatus, "unauthenticated");
        const signedOut = yield* provider.refresh;
        assert.strictEqual(signedOut.auth.status, "unauthenticated");
        assert.isUndefined(signedOut.usageLimits);
        assert.isUndefined((yield* provider.getSnapshot).usageLimits);
      }).pipe(Effect.scoped, Effect.provide(layerAlwaysRunTest)),
  );

  it.effect(
    "keeps live usage through stale enrichment and publishes subsequent probe failures",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const releaseEnrichment = yield* Deferred.make<void>();
          const refreshCount = yield* Ref.make(0);
          const probedLimits = {
            checkedAt: "2026-04-10T00:00:01.000Z",
            windows: [{ id: "primary", kind: "session", label: "Session", usedPercent: 10 }],
          } as const;
          const provider = yield* makeManagedServerProvider<TestSettings>({
            resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
            getSettings: Effect.succeed({ enabled: true }),
            streamSettings: Stream.empty,
            haveSettingsChanged: (previous, next) => previous.enabled !== next.enabled,
            initialSnapshot: () => Effect.succeed(initialSnapshot),
            checkProvider: Ref.updateAndGet(refreshCount, (count) => count + 1).pipe(
              Effect.map((count) =>
                count === 1
                  ? {
                      ...refreshedSnapshot,
                      auth: { ...refreshedSnapshot.auth, workspaceId: "ws-a" },
                      usageLimits: probedLimits,
                    }
                  : {
                      ...refreshedSnapshotSecond,
                      ...(count === 3
                        ? { auth: { ...refreshedSnapshotSecond.auth, workspaceId: "ws-b" } }
                        : {}),
                      usageLimits: {
                        checkedAt: "2026-04-10T00:00:03.000Z",
                        windows: [],
                        unavailable: { reason: "probeFailed" },
                      },
                    },
              ),
            ),
            enrichSnapshot: ({ snapshot, publishSnapshot }) =>
              Deferred.await(releaseEnrichment).pipe(
                Effect.flatMap(() =>
                  publishSnapshot({
                    ...enrichedSnapshot,
                    ...snapshot,
                    models: enrichedSnapshot.models,
                  }),
                ),
              ),
            refreshInterval: "1 hour",
          });
          yield* Stream.take(provider.streamChanges, 1).pipe(Stream.runDrain);

          const liveWindow = {
            id: "primary",
            kind: "session",
            label: "Session",
            usedPercent: 60,
          } as const;
          yield* provider.applyUsageLimits({
            checkedAt: "2026-04-10T00:00:02.000Z",
            windows: [liveWindow],
          });

          // Enrichment computed from the pre-update snapshot lands afterwards.
          yield* Deferred.succeed(releaseEnrichment, undefined);
          const enriched = yield* Stream.take(provider.streamChanges, 1).pipe(
            Stream.runCollect,
            Effect.map((chunk) => Array.from(chunk)[0]!),
          );
          assert.deepStrictEqual(enriched.models, enrichedSnapshot.models);
          assert.deepStrictEqual(enriched.usageLimits?.windows, [liveWindow]);

          // The registry can mark the last good reading as older only when it sees the failure.
          const refreshed = yield* provider.refresh;
          assert.strictEqual(refreshed.message, refreshedSnapshotSecond.message);
          assert.strictEqual(refreshed.usageLimits?.unavailable?.reason, "probeFailed");
          assert.deepStrictEqual(refreshed.usageLimits?.windows, []);
          assert.strictEqual(refreshed.auth.workspaceId, "ws-a");

          // A failed read for another workspace does not inherit those windows.
          const switched = yield* provider.refresh;
          assert.strictEqual(switched.auth.workspaceId, "ws-b");
          assert.strictEqual(switched.usageLimits?.unavailable?.reason, "probeFailed");
        }),
      ).pipe(Effect.provide(layerAlwaysRunTest)),
  );

  it.effect("refreshes once for a sign-in file size change and once for a time-only change", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fixture = yield* makeSignInWatchFixture({
          enabled: true,
          initialFile: { size: 3, mtimeMs: 1_000 },
        });
        yield* Effect.yieldNow;
        yield* Deferred.await(fixture.initialCheckDone);
        assert.strictEqual(yield* Ref.get(fixture.checkCalls), 1);

        yield* Ref.set(fixture.file, { size: 4, mtimeMs: 1_000 });
        yield* fixture.passPoll;
        assert.strictEqual(yield* Ref.get(fixture.checkCalls), 2);
        yield* fixture.passPoll;
        assert.strictEqual(yield* Ref.get(fixture.checkCalls), 2);

        yield* Ref.set(fixture.file, { size: 4, mtimeMs: 2_000 });
        yield* fixture.passPoll;
        assert.strictEqual(yield* Ref.get(fixture.checkCalls), 3);
        yield* fixture.passPoll;
        assert.strictEqual(yield* Ref.get(fixture.checkCalls), 3);
        assert.strictEqual(yield* Ref.get(fixture.openCalls), 0);
      }),
    ).pipe(Effect.provide(Layer.mergeAll(layerNeverRunTest, TestClock.layer()))),
  );

  it.effect("refreshes once when a sign-in file appears and once when it disappears", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fixture = yield* makeSignInWatchFixture({ enabled: true });
        yield* Effect.yieldNow;
        yield* Deferred.await(fixture.initialCheckDone);
        assert.strictEqual(yield* Ref.get(fixture.checkCalls), 1);

        yield* Ref.set(fixture.file, { size: 3, mtimeMs: 1_000 });
        yield* fixture.passPoll;
        assert.strictEqual(yield* Ref.get(fixture.checkCalls), 2);
        yield* fixture.passPoll;
        assert.strictEqual(yield* Ref.get(fixture.checkCalls), 2);

        yield* Ref.set(fixture.file, undefined);
        yield* fixture.passPoll;
        assert.strictEqual(yield* Ref.get(fixture.checkCalls), 3);
        yield* fixture.passPoll;
        assert.strictEqual(yield* Ref.get(fixture.checkCalls), 3);
        assert.strictEqual(yield* Ref.get(fixture.openCalls), 0);
      }),
    ).pipe(Effect.provide(Layer.mergeAll(layerNeverRunTest, TestClock.layer()))),
  );

  it.effect("does not refresh while sign-in files are unchanged across many polls", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fixture = yield* makeSignInWatchFixture({
          enabled: true,
          initialFile: { size: 3, mtimeMs: 1_000 },
        });
        yield* Effect.yieldNow;
        yield* Deferred.await(fixture.initialCheckDone);
        const initialStatCalls = yield* Ref.get(fixture.statCalls);
        for (let index = 0; index < 5; index += 1) {
          yield* fixture.passPoll;
        }
        assert.strictEqual((yield* Ref.get(fixture.statCalls)) > initialStatCalls + 3, true);
        assert.strictEqual(yield* Ref.get(fixture.checkCalls), 1);
        assert.strictEqual(yield* Ref.get(fixture.openCalls), 0);
      }),
    ).pipe(Effect.provide(Layer.mergeAll(layerNeverRunTest, TestClock.layer()))),
  );

  it.effect("never stats sign-in files for a disabled provider", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fixture = yield* makeSignInWatchFixture({
          enabled: false,
          initialFile: { size: 3, mtimeMs: 1_000 },
        });
        yield* Effect.yieldNow;
        yield* Deferred.await(fixture.initialCheckDone);
        for (let index = 0; index < 5; index += 1) {
          yield* fixture.passPoll;
        }
        assert.strictEqual(yield* Ref.get(fixture.statCalls), 0);
        assert.strictEqual(yield* Ref.get(fixture.checkCalls), 1);
        assert.strictEqual(yield* Ref.get(fixture.openCalls), 0);
      }),
    ).pipe(Effect.provide(Layer.mergeAll(layerNeverRunTest, TestClock.layer()))),
  );

  it.effect("notices a sign-out during a limits check even without periodic status checks", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const signedIn = yield* Ref.make(true);
        const checking = yield* Deferred.make<void>();
        const finish = yield* Deferred.make<void>();
        const provider = yield* makeManagedServerProvider<TestSettings>({
          resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
          getSettings: Effect.succeed({ enabled: true }),
          streamSettings: Stream.empty,
          haveSettingsChanged: () => false,
          initialSnapshot: () => Effect.succeed(initialSnapshot),
          checkProvider: Ref.get(signedIn).pipe(
            Effect.map((present) =>
              present
                ? refreshedSnapshot
                : { ...refreshedSnapshot, auth: { status: "unauthenticated" as const } },
            ),
          ),
          checkUsageLimits: Effect.gen(function* () {
            yield* Deferred.succeed(checking, undefined);
            yield* Deferred.await(finish);
            return { checkedAt: refreshedSnapshot.checkedAt, windows: [] };
          }),
          refreshOnInterval: false,
          signInFiles: ["/provider-home/auth.json"],
        }).pipe(
          Effect.provideService(
            FileSystem.FileSystem,
            FileSystem.makeNoop({
              stat: (path) =>
                Ref.get(signedIn).pipe(
                  Effect.flatMap((present) =>
                    present
                      ? Effect.succeed(signInFileInfo({ size: 3, mtimeMs: 1_000 }))
                      : Effect.fail(
                          PlatformError.systemError({
                            _tag: "NotFound",
                            module: "FileSystem",
                            method: "stat",
                            pathOrDescriptor: path,
                          }),
                        ),
                  ),
                ),
            }),
          ),
        );
        yield* Deferred.await(checking);
        yield* Ref.set(signedIn, false);
        yield* Deferred.succeed(finish, undefined);
        assert.strictEqual((yield* provider.refreshUsageLimits!).auth.status, "authenticated");
        yield* TestClock.adjust("30 seconds");
        assert.strictEqual((yield* provider.getSnapshot).auth.status, "unauthenticated");
      }),
    ).pipe(Effect.provide(Layer.mergeAll(layerNeverRunTest, TestClock.layer()))),
  );

  it.effect("notices a sign-in that lands while a check is still running", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const file = yield* Ref.make<WatchedSignInFile>({ size: 3, mtimeMs: 1_000 });
        const checks = yield* Ref.make(0);
        const firstDone = yield* Deferred.make<void>();
        const readBeforeSignIn = yield* Deferred.make<void>();
        const finishSecond = yield* Deferred.make<void>();
        const provider = yield* makeManagedServerProvider<TestSettings>({
          resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
          getSettings: Effect.succeed({ enabled: true }),
          streamSettings: Stream.empty,
          haveSettingsChanged: (previous, next) => previous.enabled !== next.enabled,
          initialSnapshot: () => Effect.succeed(initialSnapshot),
          checkProvider: Effect.gen(function* () {
            const signedIn = (yield* Ref.get(file)).size > 3;
            const count = yield* Ref.updateAndGet(checks, (n) => n + 1);
            if (count === 1) yield* Deferred.succeed(firstDone, undefined);
            if (count === 2) {
              yield* Deferred.succeed(readBeforeSignIn, undefined);
              yield* Deferred.await(finishSecond);
            }
            return {
              ...refreshedSnapshot,
              auth: {
                status: signedIn ? ("authenticated" as const) : ("unauthenticated" as const),
              },
            };
          }),
          refreshInterval: "1 hour",
          signInFiles: ["/provider-home/auth.json"],
        }).pipe(
          Effect.provideService(
            FileSystem.FileSystem,
            FileSystem.makeNoop({ stat: () => Ref.get(file).pipe(Effect.map(signInFileInfo)) }),
          ),
        );
        yield* Deferred.await(firstDone);
        yield* TestClock.adjust("30 seconds");

        const running = yield* Effect.forkChild(provider.refresh);
        yield* Deferred.await(readBeforeSignIn);
        // The person signs in with the program itself, in a terminal.
        yield* Ref.set(file, { size: 200, mtimeMs: 2_000 });
        yield* Deferred.succeed(finishSecond, undefined);
        assert.strictEqual((yield* Fiber.join(running)).auth.status, "unauthenticated");

        yield* TestClock.adjust("30 seconds");
        yield* Effect.yieldNow;
        assert.strictEqual((yield* provider.getSnapshot).auth.status, "authenticated");
        assert.strictEqual(yield* Ref.get(checks), 3);
      }),
    ).pipe(Effect.provide(Layer.mergeAll(layerNeverRunTest, TestClock.layer()))),
  );

  it.effect("does not loop when a signed-out program rewrites its sign-in file on each check", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const file = yield* Ref.make<WatchedSignInFile>({ size: 3, mtimeMs: 1_000 });
        const checks = yield* Ref.make(0);
        const firstDone = yield* Deferred.make<void>();
        yield* makeManagedServerProvider<TestSettings>({
          resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
          getSettings: Effect.succeed({ enabled: true }),
          streamSettings: Stream.empty,
          haveSettingsChanged: (previous, next) => previous.enabled !== next.enabled,
          initialSnapshot: () => Effect.succeed(initialSnapshot),
          checkProvider: Effect.gen(function* () {
            yield* Ref.update(file, ({ size, mtimeMs }) => ({ size, mtimeMs: mtimeMs + 1_000 }));
            yield* Ref.update(checks, (n) => n + 1);
            yield* Deferred.succeed(firstDone, undefined);
            return { ...refreshedSnapshot, auth: { status: "unauthenticated" as const } };
          }),
          refreshInterval: "1 hour",
          signInFiles: ["/provider-home/auth.json"],
        }).pipe(
          Effect.provideService(
            FileSystem.FileSystem,
            FileSystem.makeNoop({ stat: () => Ref.get(file).pipe(Effect.map(signInFileInfo)) }),
          ),
        );
        yield* Deferred.await(firstDone);
        for (let index = 0; index < 10; index += 1) {
          yield* TestClock.adjust("30 seconds");
          yield* Effect.yieldNow;
        }
        // The first check, and at most one more to see whether someone signed in meanwhile.
        assert.isAtMost(yield* Ref.get(checks), 2);
      }),
    ).pipe(Effect.provide(Layer.mergeAll(layerNeverRunTest, TestClock.layer()))),
  );

  it.effect("keeps following settings after a check that was cut off", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const settings = yield* Ref.make<TestSettings>({ enabled: true });
        const changes = yield* PubSub.unbounded<TestSettings>();
        const checks = yield* Ref.make(0);
        yield* makeManagedServerProvider<TestSettings>({
          resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
          getSettings: Ref.get(settings),
          streamSettings: Stream.fromPubSub(changes),
          haveSettingsChanged: (previous, next) => previous.enabled !== next.enabled,
          initialSnapshot: () => Effect.succeed(initialSnapshot),
          checkProvider: Ref.updateAndGet(checks, (n) => n + 1).pipe(
            // Signing out closes the scope of the check that is running.
            Effect.flatMap((count) =>
              count === 2 ? Effect.interrupt : Effect.succeed(refreshedSnapshot),
            ),
          ),
          refreshInterval: "1 hour",
        });
        const settle = Effect.repeat(Effect.yieldNow, { times: 20 });
        yield* settle;
        assert.strictEqual(yield* Ref.get(checks), 1);
        yield* PubSub.publish(changes, { enabled: false });
        yield* settle;
        assert.strictEqual(yield* Ref.get(checks), 2);
        yield* PubSub.publish(changes, { enabled: false });
        yield* settle;
        assert.strictEqual(yield* Ref.get(checks), 3);
      }),
    ).pipe(Effect.provide(Layer.mergeAll(layerNeverRunTest, TestClock.layer()))),
  );

  it.effect("does not loop when checkProvider itself updates a watched sign-in file", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const watchedPath = "/tmp/provider-self-touch-auth.json";
        const file = yield* Ref.make<{ size: number; mtimeMs: number }>({
          size: 100,
          mtimeMs: 1_000,
        });
        const checkCalls = yield* Ref.make(0);
        const initialCheckDone = yield* Deferred.make<void>();
        const fileSystem = FileSystem.makeNoop({
          stat: (path) =>
            Ref.get(file).pipe(
              Effect.flatMap((entry) =>
                path === watchedPath
                  ? Effect.succeed(signInFileInfo(entry))
                  : Effect.fail(
                      PlatformError.systemError({
                        _tag: "NotFound",
                        module: "FileSystem",
                        method: "stat",
                        description: "Unexpected path",
                        pathOrDescriptor: path,
                      }),
                    ),
              ),
            ),
        });
        const provider = yield* makeManagedServerProvider<TestSettings>({
          resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
          getSettings: Effect.succeed({ enabled: true }),
          streamSettings: Stream.empty,
          haveSettingsChanged: (previous, next) => previous.enabled !== next.enabled,
          initialSnapshot: () => Effect.succeed({ ...initialSnapshot, enabled: true }),
          checkProvider: Effect.gen(function* () {
            const count = yield* Ref.updateAndGet(checkCalls, (n) => n + 1);
            // Simulate a provider CLI (such as `muse usage --json`) rewriting its auth file on probe.
            yield* Ref.update(file, (entry) => ({
              size: entry.size,
              mtimeMs: entry.mtimeMs + 1_000,
            }));
            if (count === 1) {
              yield* Deferred.succeed(initialCheckDone, undefined).pipe(Effect.ignore);
            }
            return { ...refreshedSnapshot, enabled: true };
          }),
          refreshInterval: "1 hour",
          signInFiles: [watchedPath],
        }).pipe(Effect.provideService(FileSystem.FileSystem, fileSystem));

        yield* Effect.yieldNow;
        yield* Deferred.await(initialCheckDone);
        assert.strictEqual(yield* Ref.get(checkCalls), 1);

        // Multiple 30s polls must not re-trigger checkProvider due to its own write.
        for (let i = 0; i < 4; i += 1) {
          yield* TestClock.adjust("30 seconds");
          yield* Effect.yieldNow;
        }
        assert.strictEqual(yield* Ref.get(checkCalls), 1);

        // A genuine external login change still triggers exactly one refresh (not a loop).
        yield* Ref.update(file, (entry) => ({
          size: entry.size + 1,
          mtimeMs: entry.mtimeMs + 500,
        }));
        yield* TestClock.adjust("30 seconds");
        yield* Effect.yieldNow;
        assert.strictEqual(yield* Ref.get(checkCalls), 2);
        for (let i = 0; i < 4; i += 1) {
          yield* TestClock.adjust("30 seconds");
          yield* Effect.yieldNow;
        }
        assert.strictEqual(yield* Ref.get(checkCalls), 2);

        // A manual refresh that touches the auth file must not trigger a follow-up poll refresh.
        yield* provider.refresh;
        assert.strictEqual(yield* Ref.get(checkCalls), 3);
        for (let i = 0; i < 4; i += 1) {
          yield* TestClock.adjust("30 seconds");
          yield* Effect.yieldNow;
        }
        assert.strictEqual(yield* Ref.get(checkCalls), 3);
      }),
    ).pipe(Effect.provide(Layer.mergeAll(layerNeverRunTest, TestClock.layer()))),
  );

  it.effect(
    "backs off unchanged periodic checks even when enrichSnapshot adds models or advisories",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const checkCalls = yield* Ref.make(0);
          const enrichedModelSlug = yield* Ref.make("model-v1");
          yield* makeManagedServerProvider<TestSettings>({
            resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
            getSettings: Effect.succeed({ enabled: true }),
            streamSettings: Stream.empty,
            haveSettingsChanged: (previous, next) => previous.enabled !== next.enabled,
            initialSnapshot: () => Effect.succeed(initialSnapshot),
            checkProvider: Ref.updateAndGet(checkCalls, (count) => count + 1).pipe(
              Effect.map((count) => ({
                ...refreshedSnapshot,
                refreshing: true,
                checkedAt: `2026-04-10T00:00:${String(count).padStart(2, "0")}.000Z`,
              })),
            ),
            enrichSnapshot: ({ snapshot, publishSnapshot }) =>
              Ref.get(enrichedModelSlug).pipe(
                Effect.flatMap((slug) => {
                  const { refreshing: _refreshing, ...rest } = snapshot;
                  return publishSnapshot({
                    ...rest,
                    models: [
                      { slug, name: slug, isCustom: false, capabilities: emptyCapabilities },
                    ],
                  });
                }),
              ),
            refreshInterval: Duration.seconds(10),
          }).pipe(Effect.provide(layerAlwaysRunTest));
          const pass = (duration: Duration.Input) =>
            TestClock.adjust(duration).pipe(Effect.andThen(Effect.yieldNow));

          yield* Effect.yieldNow;
          assert.strictEqual(yield* Ref.get(checkCalls), 1);

          // 1st periodic check at +10s finds unchanged probed + enriched findings -> backs off to 20s.
          yield* pass("10 seconds");
          assert.strictEqual(yield* Ref.get(checkCalls), 2);
          yield* pass("19 seconds");
          assert.strictEqual(yield* Ref.get(checkCalls), 2);
          yield* pass("1 second");
          assert.strictEqual(yield* Ref.get(checkCalls), 3);

          // A real model change published by enrichment resets back to the 10s interval.
          yield* Ref.set(enrichedModelSlug, "model-v2");
          yield* pass("40 seconds");
          assert.strictEqual(yield* Ref.get(checkCalls), 4);
          yield* pass("10 seconds");
          assert.strictEqual(yield* Ref.get(checkCalls), 5);
        }),
      ).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    "a joined check interrupted by an account change does not cancel a waiting refresh",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const firstStarted = yield* Deferred.make<void>();
          const stop = yield* Deferred.make<void>();
          const checks = yield* Ref.make(0);
          const provider = yield* makeManagedServerProvider<TestSettings>({
            resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
            getSettings: Effect.succeed({ enabled: true }),
            streamSettings: Stream.empty,
            haveSettingsChanged: () => false,
            initialSnapshot: () => Effect.succeed(initialSnapshot),
            checkProvider: Ref.updateAndGet(checks, (n) => n + 1).pipe(
              Effect.flatMap((n) =>
                n === 1
                  ? Deferred.succeed(firstStarted, undefined).pipe(
                      Effect.andThen(Deferred.await(stop)),
                      Effect.andThen(Effect.interrupt),
                    )
                  : Effect.succeed(refreshedSnapshotSecond),
              ),
            ),
            refreshInterval: "1 hour",
          });
          yield* Deferred.await(firstStarted);
          const waiter = yield* provider.refresh.pipe(Effect.forkChild({ startImmediately: true }));
          yield* Effect.yieldNow;
          assert.equal(yield* Ref.get(checks), 1);
          yield* Deferred.succeed(stop, undefined);
          assert.deepStrictEqual(yield* Fiber.join(waiter), refreshedSnapshotSecond);
          assert.equal(yield* Ref.get(checks), 2);
        }),
      ).pipe(Effect.provide(layerAlwaysRunTest)),
  );

  it.effect("closing one picker leaves the provider check available to another caller", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const calls = yield* Ref.make(0);
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const provider = yield* makeManagedServerProvider<TestSettings>({
          resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
          getSettings: Effect.succeed({ enabled: true }),
          streamSettings: Stream.empty,
          haveSettingsChanged: () => false,
          initialSnapshot: () => Effect.succeed(initialSnapshot),
          checkProvider: Ref.updateAndGet(calls, (n) => n + 1).pipe(
            Effect.flatMap((n) =>
              n === 1
                ? Effect.succeed(initialSnapshot)
                : Deferred.succeed(started, undefined).pipe(
                    Effect.andThen(Deferred.await(release)),
                    Effect.as(refreshedSnapshot),
                  ),
            ),
          ),
          refreshInterval: "1 hour",
        });
        yield* TestClock.adjust("1 millis");
        const first = yield* provider.refresh.pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.await(started);
        yield* Fiber.interrupt(first);
        const settings = yield* provider.refresh.pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.succeed(release, undefined);
        assert.deepStrictEqual(yield* Fiber.join(settings), refreshedSnapshot);
        assert.equal(yield* Ref.get(calls), 2);
      }),
    ).pipe(Effect.provide(Layer.mergeAll(layerAlwaysRunTest, TestClock.layer()))),
  );

  it.effect(
    "a picker refresh gets a fresh check after a background probe, shared by concurrent clicks",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const calls = yield* Ref.make(0);
          const started = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          const nextStarted = yield* Deferred.make<void>();
          const finish = yield* Deferred.make<void>();
          const provider = yield* makeManagedServerProvider<TestSettings>({
            resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
            getSettings: Effect.succeed({ enabled: true }),
            streamSettings: Stream.empty,
            haveSettingsChanged: () => false,
            initialSnapshot: () => Effect.succeed(initialSnapshot),
            checkProvider: Ref.updateAndGet(calls, (n) => n + 1).pipe(
              Effect.flatMap((n) => {
                if (n === 1) return Effect.succeed(initialSnapshot);
                if (n === 2)
                  return Deferred.succeed(started, undefined).pipe(
                    Effect.andThen(Deferred.await(release)),
                    Effect.as(refreshedSnapshot),
                  );
                return Deferred.succeed(nextStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(finish)),
                  Effect.as(refreshedSnapshotSecond),
                );
              }),
            ),
            refreshInterval: "1 hour",
          });
          yield* TestClock.adjust("1 millis");
          const background = yield* provider.refreshBackground!.pipe(
            Effect.forkChild({ startImmediately: true }),
          );
          yield* Deferred.await(started);
          const alsoBackground = yield* provider.refreshBackground!.pipe(
            Effect.forkChild({ startImmediately: true }),
          );
          const click = yield* provider.refresh.pipe(Effect.forkChild({ startImmediately: true }));
          const settings = yield* provider.refresh.pipe(
            Effect.forkChild({ startImmediately: true }),
          );
          assert.equal(yield* Ref.get(calls), 2);
          yield* Deferred.succeed(release, undefined);
          assert.deepStrictEqual(yield* Fiber.join(background), refreshedSnapshot);
          assert.deepStrictEqual(yield* Fiber.join(alsoBackground), refreshedSnapshot);
          yield* TestClock.adjust("1 millis");
          assert.isTrue(yield* Deferred.isDone(nextStarted));
          yield* Deferred.succeed(finish, undefined);
          assert.deepStrictEqual(yield* Fiber.join(click), refreshedSnapshotSecond);
          assert.deepStrictEqual(yield* Fiber.join(settings), refreshedSnapshotSecond);
          assert.equal(yield* Ref.get(calls), 3);
        }),
      ).pipe(Effect.provide(layerAlwaysRunTest)),
  );

  it.effect(
    "coalesces concurrent refreshes at the same epoch and runs fresh after invalidation",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const checkCalls = yield* Ref.make(0);
          const firstStarted = yield* Deferred.make<void>();
          const releaseFirst = yield* Deferred.make<void>();
          const provider = yield* makeManagedServerProvider<TestSettings>({
            resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
            getSettings: Effect.succeed({ enabled: true }),
            streamSettings: Stream.empty,
            haveSettingsChanged: (previous, next) => previous.enabled !== next.enabled,
            initialSnapshot: () => Effect.succeed(initialSnapshot),
            checkProvider: Ref.updateAndGet(checkCalls, (count) => count + 1).pipe(
              Effect.flatMap((count) =>
                count === 1
                  ? Deferred.succeed(firstStarted, undefined).pipe(
                      Effect.andThen(Deferred.await(releaseFirst)),
                      Effect.as(refreshedSnapshot),
                    )
                  : Effect.succeed(refreshedSnapshotSecond),
              ),
            ),
            refreshInterval: "1 hour",
          });

          yield* Deferred.await(firstStarted);
          const concurrentA = yield* provider.refresh.pipe(Effect.forkChild);
          const concurrentB = yield* provider.refresh.pipe(Effect.forkChild);
          yield* Effect.yieldNow;
          assert.strictEqual(yield* Ref.get(checkCalls), 1);

          // Invalidating while check #1 is in flight forces a waiter started afterward to re-probe.
          yield* provider.invalidate!;
          const postInvalidation = yield* provider.refresh.pipe(Effect.forkChild);
          yield* Effect.yieldNow;

          yield* Deferred.succeed(releaseFirst, undefined);
          assert.deepStrictEqual(yield* Fiber.join(concurrentA), refreshedSnapshot);
          assert.deepStrictEqual(yield* Fiber.join(concurrentB), refreshedSnapshot);
          assert.deepStrictEqual(yield* Fiber.join(postInvalidation), refreshedSnapshotSecond);
          assert.strictEqual(yield* Ref.get(checkCalls), 2);
        }),
      ).pipe(Effect.provide(layerAlwaysRunTest)),
  );

  it.effect(
    "refreshUsageLimits awaits quota without re-running checkProvider or restarting enrichment",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const checkCalls = yield* Ref.make(0);
          const enrichCalls = yield* Ref.make(0);
          const usageCalls = yield* Ref.make(0);
          const initialEnrichDone = yield* Deferred.make<void>();
          const provider = yield* makeManagedServerProvider<TestSettings>({
            resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
            getSettings: Effect.succeed({ enabled: true }),
            streamSettings: Stream.empty,
            haveSettingsChanged: (previous, next) => previous.enabled !== next.enabled,
            initialSnapshot: () => Effect.succeed(initialSnapshot),
            checkProvider: Ref.update(checkCalls, (n) => n + 1).pipe(Effect.as(refreshedSnapshot)),
            enrichSnapshot: ({ publishSnapshot }) =>
              Ref.update(enrichCalls, (n) => n + 1).pipe(
                Effect.andThen(publishSnapshot(enrichedSnapshot)),
                Effect.andThen(Deferred.succeed(initialEnrichDone, undefined).pipe(Effect.ignore)),
              ),
            checkUsageLimits: Ref.updateAndGet(usageCalls, (n) => n + 1).pipe(
              Effect.map((call) => ({
                checkedAt: `2026-04-10T00:0${call}:00.000Z`,
                windows: [
                  { id: "session", kind: "session", label: "Session", usedPercent: call * 10 },
                ],
              })),
            ),
            refreshInterval: Duration.seconds(10),
          });

          yield* Deferred.await(initialEnrichDone);
          yield* Effect.yieldNow;
          assert.strictEqual(yield* Ref.get(checkCalls), 1);
          assert.strictEqual(yield* Ref.get(enrichCalls), 1);
          assert.strictEqual(yield* Ref.get(usageCalls), 1);

          const updated = yield* provider.refreshUsageLimits!;
          assert.strictEqual(yield* Ref.get(checkCalls), 1);
          assert.strictEqual(yield* Ref.get(enrichCalls), 1);
          assert.strictEqual(yield* Ref.get(usageCalls), 2);
          assert.strictEqual(updated.usageLimits?.windows[0]?.usedPercent, 20);
        }),
      ).pipe(Effect.provide(layerAlwaysRunTest)),
  );

  it.effect(
    "refresh trace spans tell sources, callers and shared checks apart, naming nothing",
    () =>
      Effect.gen(function* () {
        // The records the server's trace file would get, written nowhere.
        const records: EffectTraceRecord[] = [];
        const tracer = yield* makeLocalFileTracer({
          filePath: "unused",
          maxBytes: 1024,
          maxFiles: 1,
          batchWindowMs: 100,
          sink: {
            filePath: "unused",
            push: (record) => {
              if (record.type === "effect-span") records.push(record);
            },
            flush: Effect.void,
            close: () => Effect.void,
          },
          // With its own sink, the tracer never touches the disk.
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, FileSystem.makeNoop({})),
          Effect.provide(Path.layer),
        );
        const alphaId = ProviderInstanceId.make("synthetic-alpha-instance");
        const betaId = ProviderInstanceId.make("synthetic-beta-instance");
        const signInPath = "/synthetic-home/alpha-account/auth.json";
        const alphaChecks = yield* Ref.make(0);
        const betaChecks = yield* Ref.make(0);

        yield* Effect.scoped(
          Effect.gen(function* () {
            const signInFile = yield* Ref.make<WatchedSignInFile>({ size: 3, mtimeMs: 1_000 });
            const fileSystem = FileSystem.makeNoop({
              stat: () => Ref.get(signInFile).pipe(Effect.map(signInFileInfo)),
            });
            const startupStarted = yield* Deferred.make<void>();
            const releaseStartup = yield* Deferred.make<void>();
            const backgroundStarted = yield* Deferred.make<void>();
            const releaseBackground = yield* Deferred.make<void>();
            const signInChecked = yield* Deferred.make<void>();
            const timerChecked = yield* Deferred.make<void>();
            const betaRechecked = yield* Deferred.make<void>();
            const hold = (started: Deferred.Deferred<void>, release: Deferred.Deferred<void>) =>
              Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(release)));
            const signal = (checked: Deferred.Deferred<void>) =>
              Deferred.succeed(checked, undefined).pipe(Effect.asVoid);
            const alpha = yield* makeManagedServerProvider<TestSettings>({
              resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
              getSettings: Effect.succeed({ enabled: true }),
              streamSettings: Stream.empty,
              haveSettingsChanged: () => false,
              initialSnapshot: () => Effect.succeed({ ...initialSnapshot, instanceId: alphaId }),
              checkProvider: Ref.updateAndGet(alphaChecks, (n) => n + 1).pipe(
                Effect.tap((n) =>
                  n === 1
                    ? hold(startupStarted, releaseStartup)
                    : n === 2
                      ? hold(backgroundStarted, releaseBackground)
                      : signal(n === 4 ? signInChecked : timerChecked),
                ),
                Effect.as({
                  ...refreshedSnapshot,
                  instanceId: alphaId,
                  driver: ProviderDriverKind.make("synthetic-alpha-driver"),
                  auth: { status: "authenticated", email: "synthetic-alpha@example.test" },
                  message: "synthetic alpha message",
                } satisfies ServerProvider),
              ),
              refreshInterval: "10 minutes",
              signInFiles: [signInPath],
            }).pipe(Effect.provideService(FileSystem.FileSystem, fileSystem));
            yield* makeManagedServerProvider<TestSettings>({
              resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
              getSettings: Effect.succeed({ enabled: true }),
              streamSettings: Stream.empty,
              haveSettingsChanged: () => false,
              initialSnapshot: () => Effect.succeed({ ...initialSnapshot, instanceId: betaId }),
              checkProvider: Ref.updateAndGet(betaChecks, (n) => n + 1).pipe(
                Effect.tap((n) => (n === 2 ? signal(betaRechecked) : Effect.void)),
                Effect.as({
                  ...refreshedSnapshot,
                  instanceId: betaId,
                  driver: ProviderDriverKind.make("synthetic-beta-driver"),
                  status: "error",
                  message: "synthetic beta failure reading /synthetic-home/beta-account",
                } satisfies ServerProvider),
              ),
              refreshInterval: "1 hour",
            });
            const pass = (duration: Duration.Input) =>
              TestClock.adjust(duration).pipe(Effect.andThen(Effect.yieldNow));

            // A picker refresh during startup shares its check.
            yield* Deferred.await(startupStarted);
            const sharesStartup = yield* alpha.refresh.pipe(
              Effect.forkChild({ startImmediately: true }),
            );
            yield* Deferred.succeed(releaseStartup, undefined);
            yield* Fiber.join(sharesStartup);

            // Usage polls share one check; a click sits it out and runs its own.
            const poll = yield* alpha.refreshBackground!.pipe(
              Effect.forkChild({ startImmediately: true }),
            );
            yield* Deferred.await(backgroundStarted);
            const secondPoll = yield* alpha.refreshBackground!.pipe(
              Effect.forkChild({ startImmediately: true }),
            );
            const click = yield* alpha.refresh.pipe(Effect.forkChild({ startImmediately: true }));
            yield* Deferred.succeed(releaseBackground, undefined);
            yield* Fiber.join(poll);
            yield* Fiber.join(secondPoll);
            yield* Fiber.join(click);
            assert.strictEqual(yield* Ref.get(alphaChecks), 3);

            // Alpha's sign-in file changes, and beta, left in error, is checked again.
            yield* Ref.set(signInFile, { size: 4, mtimeMs: 2_000 });
            yield* pass("30 seconds");
            yield* Deferred.await(signInChecked);
            yield* pass("1 minute");
            yield* Deferred.await(betaRechecked);

            // Alpha's 10-minute timer, waiting out the sign-in check, fires once.
            // Beta's next recheck waits 2 minutes, the one after that 10.
            yield* pass("10 minutes");
            yield* Deferred.await(timerChecked);
            assert.strictEqual(yield* Ref.get(alphaChecks), 5);
            assert.strictEqual(yield* Ref.get(betaChecks), 3);
          }),
        ).pipe(
          Effect.provide(Layer.mergeAll(layerAlwaysRunTest, TestClock.layer())),
          Effect.provideService(HostProcess.Environment, {}),
          Effect.provideService(Tracer.Tracer, tracer),
        );

        // Synthetic ids, account, driver, path and messages reach no record.
        assert.isAbove(records.length, 10);
        assert.notInclude(JSON.stringify(records), "synthetic");

        const refreshes = records.filter((record) => record.name === "refreshSnapshot");
        const reasons = ["startup", "explicit", "background", "periodic", "recheck", "sign-in"];
        for (const { attributes } of refreshes) {
          assert.deepStrictEqual(
            Object.keys(attributes)
              .filter((key) => key.startsWith("provider."))
              .sort(),
            [
              "provider.refresh.outcome",
              "provider.refresh.probe",
              "provider.refresh.reason",
              "provider.refresh.slot",
              "provider.refresh.waits",
            ],
          );
          assert.include(reasons, attributes["provider.refresh.reason"]);
          assert.include(["ran", "joined"], attributes["provider.refresh.outcome"]);
          for (const key of ["slot", "probe", "waits"]) {
            assert.isTrue(Number.isSafeInteger(attributes[`provider.refresh.${key}`]));
          }
        }
        const slots = [...new Set(refreshes.map((r) => r.attributes["provider.refresh.slot"]))];
        assert.strictEqual(slots.length, 2);
        const bySlot = (slot: unknown) =>
          refreshes
            .filter((r) => r.attributes["provider.refresh.slot"] === slot)
            .map(
              ({ attributes }) =>
                `${attributes["provider.refresh.probe"]} ${attributes["provider.refresh.reason"]} ${attributes["provider.refresh.outcome"]} waits=${attributes["provider.refresh.waits"]}`,
            )
            .sort();
        const [first, second] = slots.map(bySlot);
        const [alphaSpans, betaSpans] =
          first!.length > second!.length ? [first, second] : [second, first];
        // Probes number each source's own checks; a joined caller names the check it shared.
        assert.deepStrictEqual(alphaSpans, [
          "1 explicit joined waits=0",
          "1 startup ran waits=0",
          "2 background joined waits=0",
          "2 background ran waits=0",
          "3 explicit ran waits=1",
          "4 sign-in ran waits=0",
          "5 periodic ran waits=0",
        ]);
        assert.deepStrictEqual(betaSpans, [
          "1 startup ran waits=0",
          "2 recheck ran waits=0",
          "3 recheck ran waits=0",
        ]);
      }),
  );

  it.effect("runs onSignInFilesChanged before refreshing when a watched sign-in file changes", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const signInFile = yield* Ref.make<WatchedSignInFile>({ size: 9, mtimeMs: 1_000 });
        const fileSystem = FileSystem.makeNoop({
          stat: () => Ref.get(signInFile).pipe(Effect.map(signInFileInfo)),
        });

        const hookCalls = yield* Ref.make(0);
        const checkCalls = yield* Ref.make(0);
        const initialDone = yield* Deferred.make<void>();
        const secondDone = yield* Deferred.make<void>();
        yield* makeManagedServerProvider<TestSettings>({
          resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
          getSettings: Effect.succeed({ enabled: true }),
          streamSettings: Stream.empty,
          haveSettingsChanged: () => false,
          initialSnapshot: () => Effect.succeed(initialSnapshot),
          checkProvider: Ref.updateAndGet(checkCalls, (n) => n + 1).pipe(
            Effect.tap((n) =>
              n === 1
                ? Deferred.succeed(initialDone, undefined)
                : n === 2
                  ? Deferred.succeed(secondDone, undefined)
                  : Effect.void,
            ),
            Effect.as(refreshedSnapshot),
          ),
          refreshInterval: "1 hour",
          signInFiles: ["/tmp/devin/credentials.toml"],
          onSignInFilesChanged: Ref.update(hookCalls, (n) => n + 1),
        }).pipe(Effect.provideService(FileSystem.FileSystem, fileSystem));

        yield* Deferred.await(initialDone);
        // Baseline poll with unchanged file does not trigger hook or refresh.
        yield* TestClock.adjust("30 seconds");
        yield* Effect.yieldNow;
        assert.strictEqual(yield* Ref.get(hookCalls), 0);
        assert.strictEqual(yield* Ref.get(checkCalls), 1);

        // Mutating the watched sign-in file runs the hook once before refreshing.
        yield* Ref.set(signInFile, { size: 17, mtimeMs: 2_000 });
        yield* TestClock.adjust("30 seconds");
        yield* Deferred.await(secondDone);
        assert.strictEqual(yield* Ref.get(hookCalls), 1);
        assert.strictEqual(yield* Ref.get(checkCalls), 2);
      }),
    ).pipe(Effect.provide(layerAlwaysRunTest), Effect.provideService(HostProcess.Environment, {})),
  );

  it.effect(
    "limits background checks with withBackgroundProbePermit while explicit refreshes bypass it",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const permitStarted = yield* Deferred.make<void>();
          const releasePermit = yield* Deferred.make<void>();
          const explicitDone = yield* Deferred.make<void>();
          let backgroundCalls = 0;
          let explicitCalls = 0;
          const host = ProviderHost.ProviderHost.of({
            paths: {
              cwd: process.cwd(),
              baseDir: "/t3",
              stateDir: "/t3/state",
              providerStatusCacheDir: "/t3/state/providers",
              attachmentsDir: "/t3/state/attachments",
            },
            settings: {
              get: Effect.succeed(DEFAULT_SERVER_SETTINGS),
              withSnapshot: (use) => use(DEFAULT_SERVER_SETTINGS),
              changes: Stream.empty,
              subscribe: Effect.succeed(Stream.empty),
            },
            withBackgroundProbePermit: (effect) =>
              Deferred.succeed(permitStarted, undefined).pipe(
                Effect.andThen(Deferred.await(releasePermit)),
                Effect.andThen(effect),
              ),
            shouldRunBackgroundWork: () => Effect.succeed(true),
            resolveAttachmentPath: () => null,
            credentials: () => Effect.die("unused"),
          });
          const provider = yield* makeManagedServerProvider<TestSettings>({
            resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
            getSettings: Effect.succeed({ enabled: true }),
            streamSettings: Stream.empty,
            haveSettingsChanged: () => false,
            initialSnapshot: () => Effect.succeed(initialSnapshot),
            checkProvider: Effect.sync(() => {
              if (backgroundCalls === 0) {
                backgroundCalls += 1;
                return refreshedSnapshot;
              }
              explicitCalls += 1;
              return refreshedSnapshotSecond;
            }),
            refreshInterval: "1 hour",
          }).pipe(Effect.provideService(ProviderHost.ProviderHost, host));

          // Startup background check is blocked inside withBackgroundProbePermit.
          yield* Deferred.await(permitStarted);
          assert.strictEqual(backgroundCalls, 0);

          // An explicit refresh runs straight through (waiting only on the already-started
          // startup check to release the permit once unblocked, so test a second provider
          // whose explicit check runs independently while the first is gated).
          const providerB = yield* makeManagedServerProvider<TestSettings>({
            resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
            getSettings: Effect.succeed({ enabled: true }),
            streamSettings: Stream.empty,
            haveSettingsChanged: () => false,
            initialSnapshot: () => Effect.succeed(initialSnapshot),
            checkProvider: Effect.sync(() => {
              explicitCalls += 1;
              return refreshedSnapshotSecond;
            }).pipe(Effect.tap(() => Deferred.succeed(explicitDone, undefined))),
            refreshInterval: "1 hour",
          }).pipe(
            Effect.provideService(
              ProviderHost.ProviderHost,
              ProviderHost.ProviderHost.of({
                ...host,
                initialProbeReady: Effect.never,
              }),
            ),
          );
          const manualFiber = yield* providerB.refresh.pipe(
            Effect.forkChild({ startImmediately: true }),
          );
          yield* Deferred.await(explicitDone);
          assert.deepStrictEqual(yield* Fiber.join(manualFiber), refreshedSnapshotSecond);
          assert.strictEqual(explicitCalls, 1);

          yield* Deferred.succeed(releasePermit, undefined);
          yield* Effect.yieldNow;
          assert.deepStrictEqual(yield* provider.getSnapshot, refreshedSnapshot);
          assert.strictEqual(backgroundCalls, 1);
        }),
      ).pipe(Effect.provide(TestClock.layer()), Effect.provideService(HostProcess.Environment, {})),
  );

  it.effect(
    "keeps an in-flight enrichment running on an unchanged background check, but restarts it on explicit refresh",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const enrichStarts = yield* Ref.make(0);
          const enrichInterrupted = yield* Ref.make(0);
          const firstStarted = yield* Deferred.make<void>();
          const releaseFirst = yield* Deferred.make<void>();
          const provider = yield* makeManagedServerProvider<TestSettings>({
            resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
            getSettings: Effect.succeed({ enabled: true }),
            streamSettings: Stream.empty,
            haveSettingsChanged: () => false,
            initialSnapshot: () => Effect.succeed(initialSnapshot),
            checkProvider: Effect.succeed(refreshedSnapshot),
            enrichSnapshot: ({ background, runProbe }) => {
              const body = Effect.gen(function* () {
                const n = yield* Ref.updateAndGet(enrichStarts, (c) => c + 1);
                if (n === 1) {
                  assert.strictEqual(background, true);
                  yield* Deferred.succeed(firstStarted, undefined);
                  yield* Deferred.await(releaseFirst);
                } else {
                  assert.strictEqual(background, false);
                }
              }).pipe(Effect.onInterrupt(() => Ref.update(enrichInterrupted, (c) => c + 1)));
              return runProbe ? runProbe(body) : body;
            },
            refreshInterval: "1 hour",
          }).pipe(Effect.provide(layerProviderHost({ runBackgroundWork: true })));

          yield* Deferred.await(firstStarted);
          // A second background check returning identical base findings does not kill enrichment.
          yield* provider.refreshBackground!;
          yield* Effect.yieldNow;
          assert.strictEqual(yield* Ref.get(enrichStarts), 1);
          assert.strictEqual(yield* Ref.get(enrichInterrupted), 0);

          // An explicit refresh still interrupts and restarts enrichment immediately.
          yield* provider.refresh;
          yield* Effect.yieldNow;
          assert.strictEqual(yield* Ref.get(enrichInterrupted), 1);
          assert.strictEqual(yield* Ref.get(enrichStarts), 2);
          yield* Deferred.succeed(releaseFirst, undefined);
        }),
      ).pipe(Effect.provide(TestClock.layer()), Effect.provideService(HostProcess.Environment, {})),
  );

  it.effect("applies nextPeriodicProbeOffsetFraction once to stagger periodic checks", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const checks = yield* Ref.make(0);
        const host = ProviderHost.ProviderHost.of({
          paths: {
            cwd: process.cwd(),
            baseDir: "/t3",
            stateDir: "/t3/state",
            providerStatusCacheDir: "/t3/state/providers",
            attachmentsDir: "/t3/state/attachments",
          },
          settings: {
            get: Effect.succeed(DEFAULT_SERVER_SETTINGS),
            withSnapshot: (use) => use(DEFAULT_SERVER_SETTINGS),
            changes: Stream.empty,
            subscribe: Effect.succeed(Stream.empty),
          },
          nextPeriodicProbeOffsetFraction: () => 0.5,
          shouldRunBackgroundWork: () => Effect.succeed(true),
          resolveAttachmentPath: () => null,
          credentials: () => Effect.die("unused"),
        });
        yield* makeManagedServerProvider<TestSettings>({
          resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
          getSettings: Effect.succeed({ enabled: true }),
          streamSettings: Stream.empty,
          haveSettingsChanged: () => false,
          initialSnapshot: () => Effect.succeed(initialSnapshot),
          checkProvider: Ref.update(checks, (n) => n + 1).pipe(Effect.as(refreshedSnapshot)),
          refreshInterval: Duration.seconds(10),
        }).pipe(Effect.provideService(ProviderHost.ProviderHost, host));

        yield* Effect.yieldNow;
        assert.strictEqual(yield* Ref.get(checks), 1);
        // Half of the 0.5 offset sooner than the plain 10 s, once. An unchanged check doubles the wait.
        for (const [seconds, expected] of [
          [7, 1],
          [1, 2],
          [19, 2],
          [1, 3],
        ] as const) {
          yield* TestClock.adjust(`${seconds} seconds`);
          yield* Effect.yieldNow;
          assert.strictEqual(yield* Ref.get(checks), expected);
        }
      }),
    ).pipe(Effect.provide(TestClock.layer()), Effect.provideService(HostProcess.Environment, {})),
  );
});
