import * as HostProcess from "@t3tools/shared/HostProcess";
import { describe, it, assert } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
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
import * as PlatformError from "effect/PlatformError";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ProviderHost from "./ProviderHost.ts";
import { makeManagedServerProvider } from "./managedProvider.ts";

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
  readonly runBackgroundWork: boolean;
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
      shouldRunBackgroundWork: () => Effect.succeed(input.runBackgroundWork),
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
          message: "Local ACP executable is not available on this environment's PATH.",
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

          // Quiet again (a 20 s wait). A manual refresh restarts the plain interval.
          yield* pass("5 seconds");
          yield* provider.refresh;
          assert.strictEqual(yield* calls, 9);
          yield* pass("9 seconds");
          assert.strictEqual(yield* calls, 9);
          yield* pass("1 second");
          assert.strictEqual(yield* calls, 10);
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
});
