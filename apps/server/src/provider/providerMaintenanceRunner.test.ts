// @effect-diagnostics nodeBuiltinImport:off -- A stub installer's stage step is a plain promise.
import * as NodeFSP from "node:fs/promises";
import { describe, it, assert } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerProviderUpdateState,
} from "@t3tools/contracts";
import { ServerProviderUpdateError } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientResponse } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";

import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";
import * as ModelManifest from "./ModelManifest.ts";
import * as ProviderMaintenanceRunner from "./providerMaintenanceRunner.ts";
import { HarnessUpdateDeferredError, installRelease, lastUpdate } from "./HarnessRollout.ts";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import { makeManagedServerProvider } from "@t3tools/provider-core/server/managedProvider";
import type { ProviderInstallation } from "@t3tools/provider-core/server/maintenance";
import {
  makeProviderMaintenanceCapabilities,
  type ProviderMaintenanceCapabilities,
} from "@t3tools/provider-core/server/maintenanceResolver";
const isServerProviderUpdateError = Schema.is(ServerProviderUpdateError);

const CODEX_DRIVER = ProviderDriverKind.make("codex");
const NATIVE_CLI_DRIVER = ProviderDriverKind.make("nativeCli");
const OPENCODE_DRIVER = ProviderDriverKind.make("opencode");
const CODEX_INSTANCE_ID = ProviderInstanceId.make("codex");
const NATIVE_CLI_INSTANCE_ID = ProviderInstanceId.make("nativeCli");
const OPENCODE_INSTANCE_ID = ProviderInstanceId.make("opencode");
const encoder = new TextEncoder();

// Pin a non-win32 platform so `resolveSpawnCommand` is a no-op and the raw
// `{ command, args }` assertions below hold deterministically on any host
// (including Windows). Windows-specific resolution is covered by the dedicated
// win32 case at the end of this suite.
const layerNonWindowsPlatform = Layer.succeed(HostProcess.Platform, "linux");

function lifecycleFor(provider: ProviderDriverKind): ProviderMaintenanceCapabilities {
  if (provider === NATIVE_CLI_DRIVER) {
    return makeProviderMaintenanceCapabilities({
      provider,
      packageName: null,
      updateExecutable: "native-agent",
      updateArgs: ["update"],
      updateLockKey: "native-agent",
    });
  }
  return makeProviderMaintenanceCapabilities({
    provider,
    packageName: provider === OPENCODE_DRIVER ? "opencode-ai" : "@openai/codex",
    updateExecutable: "npm",
    updateArgs:
      provider === OPENCODE_DRIVER
        ? ["install", "-g", "opencode-ai@latest"]
        : ["install", "-g", "@openai/codex@latest"],
    updateLockKey: "npm-global",
  });
}

const baseProvider: ServerProvider = {
  instanceId: CODEX_INSTANCE_ID,
  driver: CODEX_DRIVER,
  enabled: true,
  installed: true,
  version: "0.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-04-10T00:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
};

const baseNativeCliProvider: ServerProvider = {
  ...baseProvider,
  instanceId: NATIVE_CLI_INSTANCE_ID,
  driver: NATIVE_CLI_DRIVER,
};

const baseOpenCodeProvider: ServerProvider = {
  ...baseProvider,
  instanceId: OPENCODE_INSTANCE_ID,
  driver: OPENCODE_DRIVER,
};

const layerLatestVersionHttpClient = (version: string) =>
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          Response.json({ version }, { headers: { "content-type": "application/json" } }),
        ),
      ),
    ),
  );

function mockHandle(result: {
  readonly stdout?: string;
  readonly stderr?: string;
  readonly code?: number;
  readonly exitCode?: Effect.Effect<ChildProcessSpawner.ExitCode>;
}) {
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1),
    exitCode: result.exitCode ?? Effect.succeed(ChildProcessSpawner.ExitCode(result.code ?? 0)),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: Stream.make(encoder.encode(result.stdout ?? "")),
    stderr: Stream.make(encoder.encode(result.stderr ?? "")),
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });
}

function layerMockSpawner(
  handler: (
    command: string,
    args: ReadonlyArray<string>,
    options: { readonly env?: NodeJS.ProcessEnv | undefined },
  ) => {
    readonly stdout?: string;
    readonly stderr?: string;
    readonly code?: number;
    readonly exitCode?: Effect.Effect<ChildProcessSpawner.ExitCode>;
  },
) {
  return Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make((command) => {
      const childProcess = command as unknown as {
        readonly command: string;
        readonly args: ReadonlyArray<string>;
        readonly options: { readonly env?: NodeJS.ProcessEnv | undefined };
      };
      return Effect.succeed(
        mockHandle(handler(childProcess.command, childProcess.args, childProcess.options)),
      );
    }),
  );
}

function makeRegistry(
  initialProviders: ServerProvider | ReadonlyArray<ServerProvider> = baseProvider,
) {
  return Effect.gen(function* () {
    const providersRef = yield* Ref.make<ReadonlyArray<ServerProvider>>(
      Array.isArray(initialProviders) ? initialProviders : [initialProviders],
    );
    const updateStatesRef = yield* Ref.make<ReadonlyArray<ServerProviderUpdateState>>([]);

    const setProviderMaintenanceActionState = Effect.fn(
      "providerMaintenanceRunner.test.setProviderMaintenanceActionState",
    )(function* (input: {
      readonly instanceId: ProviderInstanceId;
      readonly action: "update";
      readonly state: ServerProviderUpdateState | null;
    }) {
      const updateState = input.state;
      if (updateState) {
        yield* Ref.update(updateStatesRef, (states) => [...states, updateState]);
      }
      return yield* Ref.updateAndGet(providersRef, (providers) =>
        providers.map((candidate) => {
          if (candidate.instanceId !== input.instanceId) {
            return candidate;
          }
          if (!updateState) {
            const { updateState: _updateState, ...providerWithoutUpdateState } = candidate;
            return providerWithoutUpdateState;
          }
          return {
            ...candidate,
            updateState,
          };
        }),
      );
    });

    const registry: ProviderRegistry.ProviderRegistry["Service"] = {
      getProviders: Ref.get(providersRef),
      resolveTurnModelSelection: Effect.succeed,
      getProvidersForUsageLimits: () => Ref.get(providersRef),
      refreshStaleUsageLimits: () => Effect.void,
      refresh: () => Ref.get(providersRef),
      refreshInstance: () => Ref.get(providersRef),
      refreshWorkspaceSnapshot: () => Ref.get(providersRef),
      getProviderMaintenanceCapabilitiesForInstance: (_instanceId, provider) =>
        Effect.succeed(lifecycleFor(provider)),
      setProviderMaintenanceActionState,
      setProviderRecentFailure: () => Effect.void,
      setProviderRecentUse: () => Effect.void,
      setProviderAccountLoads: () => Effect.void,
      setProviderIncidents: () => Effect.void,
      setModelUnavailable: () => Effect.void,
      recordModelHealthEvent: () => Effect.void,
      getModelFailures: Effect.succeed(new Map()),
      streamChanges: Stream.empty,
    };

    return {
      registry,
      providersRef,
      updateStatesRef,
    };
  });
}

const layerTestRunner = (
  registry: ProviderRegistry.ProviderRegistry["Service"],
  // Generic updater fixtures use synthetic versions. Keep their compatibility
  // unknown so real harness minimums do not bypass the command under test.
  manifest: ModelManifest.ModelManifestData = {
    version: 1,
    currentModels: {},
    compatibility: [CODEX_DRIVER, OPENCODE_DRIVER].map((driver) => ({
      driver,
      t3CodeRange: ">=0.0.42",
      ranges: [],
    })),
  },
) =>
  ProviderMaintenanceRunner.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(ProviderRegistry.ProviderRegistry, registry),
        Layer.succeed(ModelManifest.ModelManifest, {
          current: Effect.succeed(manifest),
          refresh: Effect.succeed(manifest),
          forceRefresh: Effect.succeed(manifest),
          refreshInBackground: Effect.void,
        }),
        // Fresh per runner so a version cached by one test cannot leak into another.
        ProviderLatestVersions.layer,
      ),
    ),
  );
/** Lives as long as the test, as the server's runner does. */
const makeTestRunner = (...options: Parameters<typeof layerTestRunner>) =>
  Layer.build(layerTestRunner(...options)).pipe(
    Effect.map((context) =>
      Context.get(context, ProviderMaintenanceRunner.ProviderMaintenanceRunner),
    ),
  );

describe("providerMaintenanceRunner", () => {
  it("tells the owner which release checks passed and when the previous version was kept", () => {
    const base = {
      at: "2026-12-17T15:30:00.000Z",
      id: "receipt",
      before: "old",
      after: "new",
      from: "1.0.0",
      to: "1.1.0",
    };
    const updated = ProviderMaintenanceRunner.checkedState(
      { ...base, phase: "updated", sourceChecks: ["provenance", "team"] },
      "Example",
    );
    assert.strictEqual(
      updated.message,
      "Updated Example to 1.1.0 · npm provenance, publisher and repo · Mac signature and Team ID",
    );
    assert.strictEqual(updated.undoId, "receipt");
    const failure = ProviderMaintenanceRunner.checkedState(
      { ...base, phase: "failed", sourceRefused: true },
      "Example",
    );
    assert.strictEqual(failure.status, "failed");
    assert.include(failure.message ?? "", "signing identity");
    assert.include(failure.message ?? "", "Kept 1.0.0");
    assert.isUndefined(failure.undoId);
    // A recorded cause replaces the generic guess: this release was never a signing problem.
    const explained = ProviderMaintenanceRunner.checkedState(
      {
        ...base,
        phase: "failed",
        sourceRefused: true,
        reason: "SSHCode's steering patch doesn't fit this release yet (session.ts changed).",
      },
      "Example",
    );
    assert.strictEqual(
      explained.message,
      "Couldn't install Example 1.1.0: SSHCode's steering patch doesn't fit this release yet (session.ts changed). Kept 1.0.0.",
    );
  });
  it("says what happens next, which depends on whether updates are automatic", () => {
    const failed = {
      at: "2026-12-17T15:30:00.000Z",
      id: "receipt",
      before: "old",
      after: "new",
      from: "1.0.0",
      to: "1.1.0",
      phase: "failed",
      reason: "Could not reach the npm registry.",
    } as const;
    const say = (record: Parameters<typeof ProviderMaintenanceRunner.checkedState>[0]) => [
      ProviderMaintenanceRunner.checkedState(record, "Example", true).message,
      ProviderMaintenanceRunner.checkedState(record, "Example").message,
    ];
    assert.deepStrictEqual(say({ ...failed, retryFetch: true }), [
      "Couldn't install Example 1.1.0: Could not reach the npm registry. Kept 1.0.0. SSHCode tries again by itself.",
      "Couldn't install Example 1.1.0: Could not reach the npm registry. Kept 1.0.0.",
    ]);
    assert.deepStrictEqual(say({ ...failed, reason: "It refused to start: too old" }), [
      "Couldn't install Example 1.1.0: It refused to start: too old. Kept 1.0.0 until the next version.",
      "Couldn't install Example 1.1.0: It refused to start: too old. Kept 1.0.0.",
    ]);
    const slow = "it took too long and is tried again later";
    assert.deepStrictEqual(say({ ...failed, retryFetch: true, reason: slow }), [
      "Couldn't install Example 1.1.0: it took too long and is tried again later. Kept 1.0.0.",
      "Couldn't install Example 1.1.0: it took too long. Kept 1.0.0.",
    ]);
  });

  it.effect("runs the allowlisted provider update command and records success", () => {
    const calls: Array<{ command: string; args: ReadonlyArray<string> }> = [];
    return Effect.gen(function* () {
      const { registry, updateStatesRef } = yield* makeRegistry(baseNativeCliProvider);
      const updater = yield* makeTestRunner(registry);

      const result = yield* updater.updateProvider(NATIVE_CLI_DRIVER);
      assert.deepStrictEqual(calls, [
        {
          command: "native-agent",
          args: ["update"],
        },
      ]);
      assert.strictEqual(result.providers[0]?.updateState?.status, "succeeded");
      assert.deepStrictEqual(
        (yield* Ref.get(updateStatesRef)).map((state) => [state.status, state.message]),
        [
          ["queued", "Waiting for another provider update to finish."],
          ["running", "Checking for the latest version"],
          ["running", "Running native-agent update"],
          ["running", "Verifying the installed version"],
          ["succeeded", "Provider updated."],
        ],
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          layerNonWindowsPlatform,
          layerLatestVersionHttpClient("0.0.0"),
          layerMockSpawner((command, args) => {
            calls.push({ command, args });
            return { stdout: "updated" };
          }),
        ),
      ),
    );
  });

  it.effect(
    "restores the previous version when an update leaves the provider unable to start",
    () => {
      const calls: Array<{
        command: string;
        args: ReadonlyArray<string>;
        env: NodeJS.ProcessEnv | undefined;
      }> = [];
      const env = { PATH: "/fixture/bin", CODEX_HOME: "/fixture/home" };
      const capabilities = makeProviderMaintenanceCapabilities({
        provider: CODEX_DRIVER,
        packageName: "@openai/codex",
        updateExecutable: "/fixture/bin/npm",
        updateArgs: [
          "install",
          "-g",
          "--prefix",
          "/fixture",
          "--allow-scripts=@openai/codex",
          "@openai/codex@latest",
        ],
        updateLockKey: "npm-global:/fixture",
        env,
      });
      return Effect.gen(function* () {
        const sibling = { ...baseProvider, instanceId: ProviderInstanceId.make("codex_work") };
        const { registry, providersRef, updateStatesRef } = yield* makeRegistry([
          { ...baseProvider, version: "v0.167.0" },
          sibling,
        ]);
        const updater = yield* makeTestRunner({
          ...registry,
          // The broken install no longer proves installer ownership. Restoration
          // must use the command captured before the update, including its env.
          getProviderMaintenanceCapabilitiesForInstance: () =>
            Effect.sync(() =>
              calls.length === 1 ? { ...capabilities, update: null } : capabilities,
            ),
          refreshInstance: (instanceId) =>
            Ref.updateAndGet(providersRef, (providers) =>
              providers.map((provider) =>
                provider.instanceId === instanceId
                  ? {
                      ...provider,
                      installed: calls.length === 2,
                      status: calls.length === 2 ? "ready" : "error",
                      version: calls.length === 2 ? "0.167.0" : null,
                    }
                  : provider,
              ),
            ),
        });

        const result = yield* updater.updateProvider(CODEX_DRIVER);
        assert.deepStrictEqual(calls, [
          { command: "/fixture/bin/npm", args: capabilities.update!.args, env },
          {
            command: "/fixture/bin/npm",
            args: [...capabilities.update!.args.slice(0, -1), "@openai/codex@0.167.0"],
            env,
          },
        ]);
        assert.strictEqual(result.providers[0]?.installed, true);
        assert.strictEqual(result.providers[0]?.version, "0.167.0");
        assert.strictEqual(result.providers[0]?.updateState?.status, "failed");
        assert.strictEqual(
          result.providers[0]?.updateState?.message,
          "The new version did not start, so 0.167.0 was put back. Its download may still be publishing: try again in a few minutes.",
        );
        assert.include(result.providers[0]?.updateState?.output, "update output");
        assert.include(result.providers[0]?.updateState?.output, "restore output");
        assert.deepStrictEqual(result.providers[1], sibling);
        assert.include(
          (yield* Ref.get(updateStatesRef)).map((state) => state.message),
          "The new version did not start. Restoring 0.167.0",
        );
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            layerNonWindowsPlatform,
            layerLatestVersionHttpClient("0.167.1"),
            layerMockSpawner((command, args, options) => {
              calls.push({ command, args, env: options.env });
              return { stdout: calls.length === 1 ? "update output" : "restore output" };
            }),
          ),
        ),
      );
    },
  );

  it.effect.each([
    { reason: "the previous version is unknown", version: null, pinnable: true },
    { reason: "the installer cannot pin a version", version: "0.167.0", pinnable: false },
    { reason: "the previous version cannot be pinned", version: "unknown", pinnable: true },
  ])("fails plainly without restoring when $reason", ({ version, pinnable }) => {
    const calls: Array<string> = [];
    return Effect.gen(function* () {
      const { registry, providersRef } = yield* makeRegistry({ ...baseProvider, version });
      const updater = yield* makeTestRunner({
        ...registry,
        getProviderMaintenanceCapabilitiesForInstance: () =>
          Effect.succeed({
            ...lifecycleFor(CODEX_DRIVER),
            update: {
              ...lifecycleFor(CODEX_DRIVER).update!,
              lockKey: pinnable ? "npm-global:/fixture" : "native",
            },
          }),
        refreshInstance: () =>
          Ref.updateAndGet(providersRef, (providers) =>
            providers.map((provider) => ({ ...provider, installed: false, version: null })),
          ),
      });

      const result = yield* updater.updateProvider(CODEX_DRIVER);
      assert.strictEqual(calls.length, 1);
      assert.strictEqual(result.providers[0]?.updateState?.status, "failed");
      assert.include(result.providers[0]?.updateState?.message, "The provider cannot start");
      assert.include(
        result.providers[0]?.updateState?.message,
        "Run the update again in a few minutes.",
      );
      assert.include(
        result.providers[0]?.updateState?.message,
        version
          ? "this installer cannot restore the previous version"
          : "previous version is unknown",
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          layerNonWindowsPlatform,
          layerLatestVersionHttpClient("0.167.1"),
          layerMockSpawner((command) => {
            calls.push(command);
            return { stdout: "updated" };
          }),
        ),
      ),
    );
  });

  it.effect.each([
    { reason: "exits nonzero", code: 1, installed: false, version: null, throws: false },
    { reason: "cannot spawn", code: 0, installed: false, version: null, throws: true },
    {
      reason: "exits 0 but still cannot start",
      code: 0,
      installed: false,
      version: null,
      throws: false,
    },
    {
      reason: "installs the wrong version",
      code: 0,
      installed: true,
      version: "0.167.1",
      throws: false,
    },
    {
      reason: "leaves the version unknown",
      code: 0,
      installed: true,
      version: null,
      throws: false,
    },
  ])("reports failed recovery when the restore $reason", ({ code, installed, version, throws }) => {
    const calls: Array<ReadonlyArray<string>> = [];
    return Effect.gen(function* () {
      const { registry, providersRef } = yield* makeRegistry({
        ...baseProvider,
        version: "0.167.0",
      });
      const updater = yield* makeTestRunner({
        ...registry,
        getProviderMaintenanceCapabilitiesForInstance: () =>
          Effect.succeed({
            ...lifecycleFor(CODEX_DRIVER),
            update: { ...lifecycleFor(CODEX_DRIVER).update!, lockKey: "npm-global:/fixture" },
          }),
        refreshInstance: () =>
          Ref.updateAndGet(providersRef, (providers) =>
            providers.map((provider) => ({
              ...provider,
              installed: calls.length === 2 && installed,
              version: calls.length === 2 ? version : null,
            })),
          ),
      });

      const result = yield* updater.updateProvider(CODEX_DRIVER);
      assert.deepStrictEqual(
        calls.map((args) => args.at(-1)),
        ["@openai/codex@latest", "@openai/codex@0.167.0"],
      );
      assert.strictEqual(result.providers[0]?.updateState?.status, "failed");
      assert.strictEqual(
        result.providers[0]?.updateState?.message,
        "The provider could not start after the update, and restoring 0.167.0 failed. Run the update again in a few minutes.",
      );
      if (code !== 0) assert.include(result.providers[0]?.updateState?.output, "restore failed");
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          layerNonWindowsPlatform,
          layerLatestVersionHttpClient("0.167.1"),
          layerMockSpawner((_command, args) => {
            calls.push(args);
            if (calls.length === 2 && throws) throw new Error("restore spawn failed");
            return calls.length === 1 ? {} : { code, stderr: "restore failed" };
          }),
        ),
      ),
    );
  });

  it.effect("reports failed recovery when restoring the previous version times out", () => {
    const restoring = Deferred.makeUnsafe<void>();
    const calls: Array<ReadonlyArray<string>> = [];
    return Effect.gen(function* () {
      const { registry, providersRef } = yield* makeRegistry({
        ...baseProvider,
        version: "0.167.0",
      });
      const updater = yield* makeTestRunner({
        ...registry,
        getProviderMaintenanceCapabilitiesForInstance: () =>
          Effect.succeed({
            ...lifecycleFor(CODEX_DRIVER),
            update: { ...lifecycleFor(CODEX_DRIVER).update!, lockKey: "npm-global:/fixture" },
          }),
        refreshInstance: () =>
          Ref.updateAndGet(providersRef, (providers) =>
            providers.map((provider) => ({ ...provider, installed: false, version: null })),
          ),
      });

      const fiber = yield* updater.updateProvider(CODEX_DRIVER).pipe(Effect.forkChild);
      yield* Deferred.await(restoring);
      yield* TestClock.adjust(Duration.minutes(5));
      const result = yield* Fiber.join(fiber);
      assert.strictEqual(calls.length, 2);
      assert.strictEqual(result.providers[0]?.updateState?.status, "failed");
      assert.strictEqual(
        result.providers[0]?.updateState?.message,
        "The provider could not start after the update, and restoring 0.167.0 failed. Run the update again in a few minutes.",
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          layerNonWindowsPlatform,
          layerLatestVersionHttpClient("0.167.1"),
          layerMockSpawner((_command, args) => {
            calls.push(args);
            return calls.length === 1
              ? {}
              : {
                  exitCode: Deferred.succeed(restoring, undefined).pipe(
                    Effect.andThen(Effect.never),
                  ),
                };
          }),
        ),
      ),
    );
  });

  it.effect(
    "keeps a successful update when the binary is present but its version is unreadable",
    () => {
      return Effect.gen(function* () {
        const { registry, providersRef } = yield* makeRegistry(baseNativeCliProvider);
        // A native CLI version probe can fail immediately after a successful update.
        const updater = yield* makeTestRunner({
          ...registry,
          refreshInstance: () =>
            Ref.updateAndGet(providersRef, (providers) =>
              providers.map((provider) => ({
                ...provider,
                installed: true,
                version: null,
                status: "error",
              })),
            ),
        });

        const result = yield* updater.updateProvider(NATIVE_CLI_DRIVER);
        assert.strictEqual(result.providers[0]?.updateState?.status, "succeeded");
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            layerNonWindowsPlatform,
            layerLatestVersionHttpClient("0.0.0"),
            layerMockSpawner(() => ({ stdout: "updated" })),
          ),
        ),
      );
    },
  );

  it.effect("spawns the updater with the environment its capabilities declare", () => {
    const seen: Array<NodeJS.ProcessEnv | undefined> = [];
    return Effect.gen(function* () {
      const { registry } = yield* makeRegistry(baseProvider);
      const updater = yield* makeTestRunner({
        ...registry,
        getProviderMaintenanceCapabilitiesForInstance: (_instanceId, provider) =>
          Effect.succeed({
            ...lifecycleFor(provider),
            update: {
              command: "codex update",
              executable: "/work/codex-home/packages/standalone/bin/codex",
              args: ["update"],
              lockKey: "codex-native",
              env: { CODEX_HOME: "/work/codex-home" },
            },
          }),
      });

      yield* updater.updateProvider(CODEX_DRIVER);
      assert.deepStrictEqual(seen, [{ CODEX_HOME: "/work/codex-home" }]);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          layerNonWindowsPlatform,
          layerLatestVersionHttpClient("0.0.0"),
          layerMockSpawner((_command, _args, options) => {
            seen.push(options.env);
            return { stdout: "updated" };
          }),
        ),
      ),
    );
  });

  it.effect("re-resolves ownership before running and executes the fresh command", () => {
    const calls: Array<{ command: string; args: ReadonlyArray<string> }> = [];
    const fresh: Array<boolean> = [];
    return Effect.gen(function* () {
      const { registry } = yield* makeRegistry(baseProvider);
      const updater = yield* makeTestRunner({
        ...registry,
        getProviderMaintenanceCapabilitiesForInstance: (_instanceId, provider, options) => {
          fresh.push(options?.fresh === true);
          return Effect.succeed(
            makeProviderMaintenanceCapabilities({
              provider,
              packageName: "@openai/codex",
              updateExecutable: options?.fresh ? "/opt/homebrew/bin/brew" : "brew",
              updateArgs: ["upgrade", "--cask", "codex"],
              updateLockKey: "homebrew",
            }),
          );
        },
      });

      yield* updater.updateProvider(CODEX_DRIVER);
      // Cached read picks the lock; the two fresh reads bracket the command.
      assert.deepStrictEqual(fresh, [false, true, true]);
      assert.deepStrictEqual(calls, [
        { command: "/opt/homebrew/bin/brew", args: ["upgrade", "--cask", "codex"] },
      ]);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          layerNonWindowsPlatform,
          layerLatestVersionHttpClient("0.0.0"),
          layerMockSpawner((command, args) => {
            calls.push({ command, args });
            return { stdout: "updated" };
          }),
        ),
      ),
    );
  });

  it.effect("reports the installer's latest output line while the update runs", () => {
    const exited = Deferred.makeUnsafe<ChildProcessSpawner.ExitCode>();
    return Effect.gen(function* () {
      const { registry, updateStatesRef } = yield* makeRegistry(baseNativeCliProvider);
      const updater = yield* makeTestRunner(registry);
      const runningMessages = Ref.get(updateStatesRef).pipe(
        Effect.map((states) =>
          states.filter((state) => state.status === "running").map((state) => state.message),
        ),
      );

      const fiber = yield* updater.updateProvider(NATIVE_CLI_DRIVER).pipe(Effect.forkChild);
      // The update first takes the cross-server lease with real file I/O, which simulated time
      // cannot advance, so wait in real time until the installer has reported its output.
      for (let attempt = 0; attempt < 300; attempt += 1) {
        yield* TestClock.adjust(Duration.seconds(1));
        if ((yield* runningMessages).length >= 3) break;
        yield* Effect.sleep("10 millis").pipe(TestClock.withLive);
      }
      assert.deepStrictEqual(yield* runningMessages, [
        "Checking for the latest version",
        "Running native-agent update",
        "80%",
      ]);

      yield* Deferred.succeed(exited, ChildProcessSpawner.ExitCode(0));
      const result = yield* Fiber.join(fiber);
      assert.strictEqual(result.providers[0]?.updateState?.status, "succeeded");
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          layerNonWindowsPlatform,
          layerLatestVersionHttpClient("0.0.0"),
          layerMockSpawner(() => ({
            stdout: "Checking for updates\nDownloading 2.1.293\n\u001b[32m 40%\u001b[0m\r 80%",
            exitCode: Deferred.await(exited),
          })),
        ),
      ),
    );
  });

  it("splits installer output into clean status lines", () => {
    assert.deepStrictEqual(ProviderMaintenanceRunner.splitOutputLines("Down", "loading\r\n 5"), {
      lines: ["Downloading"],
      partialLine: " 5",
    });
    assert.strictEqual(
      ProviderMaintenanceRunner.toProgressLine("\u001b[1m==>\u001b[0m  Pouring"),
      "==> Pouring",
    );
    assert.strictEqual(ProviderMaintenanceRunner.toProgressLine(" \t "), null);
    assert.strictEqual(
      ProviderMaintenanceRunner.splitOutputLines("x".repeat(5_000), "y").partialLine.length,
      4_096,
    );
    assert.strictEqual(ProviderMaintenanceRunner.toProgressLine("x".repeat(300))?.length, 200);
  });

  it.effect("aborts without running when the installation changed since the advisory", () => {
    const calls: Array<string> = [];
    return Effect.gen(function* () {
      const { registry, updateStatesRef } = yield* makeRegistry(baseProvider);
      const updater = yield* makeTestRunner({
        ...registry,
        getProviderMaintenanceCapabilitiesForInstance: (_instanceId, provider, options) =>
          Effect.succeed(
            options?.fresh
              ? makeProviderMaintenanceCapabilities({
                  provider,
                  packageName: "@openai/codex",
                  updateExecutable: null,
                  updateArgs: [],
                  updateLockKey: null,
                })
              : lifecycleFor(provider),
          ),
      });

      const result = yield* updater.updateProvider(CODEX_DRIVER);
      assert.deepStrictEqual(calls, []);
      assert.strictEqual(result.providers[0]?.updateState?.status, "failed");
      assert.strictEqual(
        result.providers[0]?.updateState?.message,
        "This provider was installed anew in the meantime. Refresh, then update again.",
      );
      assert.deepStrictEqual(
        (yield* Ref.get(updateStatesRef)).map((state) => state.status),
        ["queued", "running", "failed"],
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          layerNonWindowsPlatform,
          layerLatestVersionHttpClient("0.0.0"),
          layerMockSpawner((command) => {
            calls.push(command);
            return { stdout: "updated" };
          }),
        ),
      ),
    );
  });

  it.effect.each([
    { latest: "0.0.0", status: "succeeded", message: "Provider updated." },
    {
      latest: "9.9.9",
      status: "unchanged",
      message: "This provider was installed anew in the meantime.",
    },
  ])(
    "an account sharing an install another account just updated ends $status",
    ({ latest, status, message }) => {
      const calls: Array<string> = [];
      return Effect.gen(function* () {
        const { registry } = yield* makeRegistry(baseProvider);
        // Max 1 and Max 2 share one install: the other account's update replaced it.
        const withRoot = (provider: ProviderDriverKind, root: string) => {
          const caps = lifecycleFor(provider);
          return {
            ...caps,
            update: {
              ...caps.update!,
              installation: {
                key: "shared",
                root,
                entry: `${root}/bin/codex`,
                check: async () => {
                  throw Error("unexpected");
                },
              },
            },
          };
        };
        const updater = yield* makeTestRunner({
          ...registry,
          getProviderMaintenanceCapabilitiesForInstance: (_instanceId, provider, options) =>
            Effect.succeed(withRoot(provider, options?.fresh ? "/releases/new" : "/releases/old")),
        });

        const result = yield* updater.updateProvider(CODEX_DRIVER);
        assert.deepStrictEqual(calls, []);
        assert.strictEqual(result.providers[0]?.updateState?.status, status);
        assert.strictEqual(result.providers[0]?.updateState?.message, message);
        // An up-to-date replacement cannot satisfy an Undo of the previous installation.
        const undo = yield* updater.updateProvider({
          provider: CODEX_DRIVER,
          undoId: "old-receipt",
        });
        assert.strictEqual(undo.providers[0]?.updateState?.status, "failed");
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            layerNonWindowsPlatform,
            layerLatestVersionHttpClient(latest),
            layerMockSpawner((command) => {
              calls.push(command);
              return { stdout: "updated" };
            }),
          ),
        ),
      );
    },
  );

  it.effect("uses the resolved provider capabilities when choosing the update executable", () => {
    const calls: Array<{ command: string; args: ReadonlyArray<string> }> = [];
    return Effect.gen(function* () {
      const { registry } = yield* makeRegistry({
        ...baseProvider,
        versionAdvisory: {
          status: "behind_latest",
          currentVersion: "2.0.14",
          latestVersion: "2.1.123",
          updateCommand: "bun i -g @anthropic-ai/claude-code@latest",
          canUpdate: true,
          checkedAt: "2026-04-30T12:00:00.000Z",
          message: "Update available.",
        },
      });
      const updater = yield* makeTestRunner({
        ...registry,
        getProviderMaintenanceCapabilitiesForInstance: () =>
          Effect.succeed(
            makeProviderMaintenanceCapabilities({
              provider: CODEX_DRIVER,
              packageName: "@openai/codex",
              updateExecutable: "bun",
              updateArgs: ["i", "-g", "@openai/codex@latest"],
              updateLockKey: "bun-global",
            }),
          ),
      });

      yield* updater.updateProvider(CODEX_DRIVER);
      assert.deepStrictEqual(calls, [
        {
          command: "bun",
          args: ["i", "-g", "@openai/codex@latest"],
        },
      ]);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          layerNonWindowsPlatform,
          layerLatestVersionHttpClient("0.0.0"),
          layerMockSpawner((command, args) => {
            calls.push({ command, args });
            return { stdout: "updated" };
          }),
        ),
      ),
    );
  });

  it.effect(
    "runs update commands through Effect ChildProcess when no test runner is injected",
    () => {
      const calls: Array<{ command: string; args: ReadonlyArray<string> }> = [];
      return Effect.gen(function* () {
        const { registry } = yield* makeRegistry(baseProvider);
        const runner = yield* makeTestRunner(registry);

        const result = yield* runner.updateProvider(CODEX_DRIVER);

        assert.deepStrictEqual(calls, [
          {
            command: "npm",
            args: ["install", "-g", "@openai/codex@latest"],
          },
        ]);
        assert.strictEqual(result.providers[0]?.updateState?.status, "succeeded");
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            layerNonWindowsPlatform,
            layerLatestVersionHttpClient("0.0.0"),
            layerMockSpawner((command, args) => {
              calls.push({ command, args });
              return { stdout: "updated" };
            }),
          ),
        ),
      );
    },
  );

  it.effect("updates a single provider instance without touching sibling instances", () => {
    const calls: Array<{ command: string; args: ReadonlyArray<string> }> = [];
    return Effect.gen(function* () {
      const personalInstanceId = ProviderInstanceId.make("codex_personal");
      const workInstanceId = ProviderInstanceId.make("codex_work");
      const refreshedInstanceIds: Array<ProviderInstanceId> = [];
      const { registry } = yield* makeRegistry([
        {
          ...baseProvider,
          instanceId: personalInstanceId,
          version: "0.124.0-alpha.3",
        },
        {
          ...baseProvider,
          instanceId: workInstanceId,
          version: "0.124.0-alpha.3",
        },
      ]);
      const updater = yield* makeTestRunner({
        ...registry,
        getProviderMaintenanceCapabilitiesForInstance: (instanceId, provider) =>
          Effect.succeed(
            makeProviderMaintenanceCapabilities({
              provider,
              packageName: "@openai/codex-instance-test",
              updateExecutable: "vp",
              updateArgs: ["i", "-g", "@openai/codex"],
              updateLockKey: "vite-plus-global",
            }),
          ).pipe(
            Effect.tap(() => Effect.sync(() => assert.strictEqual(instanceId, personalInstanceId))),
          ),
        refreshInstance: (instanceId) =>
          registry.refreshInstance(instanceId).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                refreshedInstanceIds.push(instanceId);
              }),
            ),
          ),
      });

      const result = yield* updater.updateProvider({
        provider: CODEX_DRIVER,
        instanceId: personalInstanceId,
      });

      assert.deepStrictEqual(calls, [
        {
          command: "vp",
          args: ["i", "-g", "@openai/codex"],
        },
      ]);
      assert.deepStrictEqual(refreshedInstanceIds, [personalInstanceId]);
      assert.strictEqual(result.providers[0]?.instanceId, personalInstanceId);
      assert.strictEqual(result.providers[0]?.updateState?.status, "succeeded");
      assert.strictEqual(result.providers[1]?.instanceId, workInstanceId);
      assert.strictEqual(result.providers[1]?.updateState, undefined);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          layerNonWindowsPlatform,
          layerLatestVersionHttpClient("0.124.0-alpha.3"),
          layerMockSpawner((command, args) => {
            calls.push({ command, args });
            return { stdout: "updated" };
          }),
        ),
      ),
    );
  });

  it.effect("records command failure output in provider update state", () =>
    Effect.gen(function* () {
      const { registry } = yield* makeRegistry();
      const updater = yield* makeTestRunner(registry);

      const result = yield* updater.updateProvider(CODEX_DRIVER);
      const updateState = result.providers[0]?.updateState;

      assert.strictEqual(updateState?.status, "failed");
      assert.strictEqual(
        updateState?.message,
        "The update stopped with an error (code 1). Try again, or run its command in a terminal.",
      );
      assert.include(updateState?.output ?? "", "permission denied");
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          layerNonWindowsPlatform,
          layerLatestVersionHttpClient("0.0.0"),
          layerMockSpawner(() => ({ stderr: "permission denied", code: 1 })),
        ),
      ),
    ),
  );

  it.effect(
    "marks successful commands as unchanged when the refreshed provider is still outdated",
    () =>
      Effect.gen(function* () {
        const { registry } = yield* makeRegistry({
          ...baseProvider,
          installed: true,
          version: "0.1.0",
        });
        const updater = yield* makeTestRunner(registry);

        const result = yield* updater.updateProvider(CODEX_DRIVER);

        assert.strictEqual(result.providers[0]?.updateState?.status, "unchanged");
        assert.include(
          result.providers[0]?.updateState?.message ?? "",
          "old version is still there",
        );
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            layerNonWindowsPlatform,
            layerLatestVersionHttpClient("9.9.9"),
            layerMockSpawner(() => ({ stdout: "updated" })),
          ),
        ),
      ),
  );

  it.effect(
    "two servers refuse to start installers without a working shared lock, then retry",
    () => {
      let attempts = 0;
      return Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "updates-lock-" });
        const blocked = path.join(root, "t3code-provider-updates");
        yield* fs.writeFileString(blocked, "not a folder");
        const a = yield* makeTestRunner((yield* makeRegistry(baseNativeCliProvider)).registry);
        const b = yield* makeTestRunner((yield* makeRegistry(baseNativeCliProvider)).registry);
        try {
          vi.stubEnv("TMPDIR", root).stubEnv("TEMP", root).stubEnv("TMP", root);
          const results = yield* Effect.all(
            [a.updateProvider(NATIVE_CLI_DRIVER), b.updateProvider(NATIVE_CLI_DRIVER)],
            { concurrency: 2 },
          );
          assert.strictEqual(attempts, 0);
          for (const result of results) {
            const state = result.providers[0]?.updateState;
            assert.strictEqual(state?.status, "failed");
            assert.include(state?.message ?? "", "try again");
          }
          yield* fs.remove(blocked);
          const retry = yield* a.updateProvider(NATIVE_CLI_DRIVER);
          assert.strictEqual(retry.providers[0]?.updateState?.status, "succeeded");
          assert.strictEqual(attempts, 1);
        } finally {
          vi.unstubAllEnvs();
        }
      }).pipe(
        Effect.scoped,
        Effect.provide([
          NodeServices.layer,
          layerNonWindowsPlatform,
          layerLatestVersionHttpClient("0.0.0"),
          layerMockSpawner(() => {
            attempts++;
            return { stdout: "updated" };
          }),
        ]),
      );
    },
  );

  it.effect("prevents concurrent updates for the same provider", () => {
    const startedLatch: { resolve: () => void } = { resolve: () => {} };
    const releaseLatch: { resolve: () => void } = { resolve: () => {} };
    const started = new Promise<void>((resolve) => {
      startedLatch.resolve = resolve;
    });
    const release = new Promise<void>((resolve) => {
      releaseLatch.resolve = resolve;
    });
    return Effect.gen(function* () {
      const { registry } = yield* makeRegistry();
      const updater = yield* makeTestRunner(registry);

      const first = yield* updater.updateProvider(CODEX_DRIVER).pipe(Effect.forkScoped);
      yield* Effect.promise(() => started);

      const second = yield* updater.updateProvider(CODEX_DRIVER).pipe(Effect.exit);
      assert.strictEqual(Exit.isFailure(second), true);
      if (Exit.isFailure(second)) {
        const error = Cause.squash(second.cause);
        assert.strictEqual(isServerProviderUpdateError(error), true);
        if (isServerProviderUpdateError(error)) {
          assert.include(error.reason, "already being updated");
        }
      }

      releaseLatch.resolve();
      yield* Fiber.join(first);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          layerNonWindowsPlatform,
          layerLatestVersionHttpClient("0.0.0"),
          layerMockSpawner(() => {
            startedLatch.resolve();
            return {
              stdout: "updated",
              exitCode: Effect.promise(() => release).pipe(
                Effect.as(ChildProcessSpawner.ExitCode(0)),
              ),
            };
          }),
        ),
      ),
    );
  });

  it.effect("serializes different providers that share the same update lock key", () => {
    const firstStartedLatch: { resolve: () => void } = { resolve: () => {} };
    const releaseFirstLatch: { resolve: () => void } = { resolve: () => {} };
    const firstStarted = new Promise<void>((resolve) => {
      firstStartedLatch.resolve = resolve;
    });
    const releaseFirst = new Promise<void>((resolve) => {
      releaseFirstLatch.resolve = resolve;
    });
    const calls: Array<string> = [];
    return Effect.gen(function* () {
      const { registry } = yield* makeRegistry([baseProvider, baseOpenCodeProvider]);
      const updater = yield* makeTestRunner({
        ...registry,
        getProviderMaintenanceCapabilitiesForInstance: (_instanceId, provider) =>
          Effect.succeed(
            makeProviderMaintenanceCapabilities({
              provider,
              packageName: provider === OPENCODE_DRIVER ? "opencode-ai" : "@openai/codex",
              updateExecutable: "npm",
              updateArgs:
                provider === OPENCODE_DRIVER
                  ? ["install", "-g", "opencode-ai@latest"]
                  : ["install", "-g", "@openai/codex@latest"],
              updateLockKey: "npm-global",
            }),
          ),
      });

      const first = yield* updater.updateProvider(CODEX_DRIVER).pipe(Effect.forkScoped);
      yield* Effect.promise(() => firstStarted);

      const second = yield* updater.updateProvider(OPENCODE_DRIVER).pipe(Effect.forkScoped);
      let providersWhileQueued: ReadonlyArray<ServerProvider> = [];
      for (let attempt = 0; attempt < 20; attempt += 1) {
        providersWhileQueued = yield* registry.getProviders;
        const queuedStatus = providersWhileQueued.find(
          (provider) => provider.instanceId === OPENCODE_INSTANCE_ID,
        )?.updateState?.status;
        if (queuedStatus === "queued") {
          break;
        }
        yield* Effect.yieldNow;
      }
      assert.deepStrictEqual(calls, ["install -g @openai/codex@latest"]);
      assert.strictEqual(
        providersWhileQueued.find((provider) => provider.instanceId === OPENCODE_INSTANCE_ID)
          ?.updateState?.status,
        "queued",
      );

      releaseFirstLatch.resolve();
      yield* Fiber.join(first);
      yield* Fiber.join(second);
      assert.deepStrictEqual(calls, [
        "install -g @openai/codex@latest",
        "install -g opencode-ai@latest",
      ]);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          layerNonWindowsPlatform,
          layerLatestVersionHttpClient("2.0.0"),
          layerMockSpawner((_command, args) => {
            calls.push(args.join(" "));
            if (calls.length === 1) {
              firstStartedLatch.resolve();
              return {
                stdout: "updated",
                exitCode: Effect.promise(() => releaseFirst).pipe(
                  Effect.as(ChildProcessSpawner.ExitCode(0)),
                ),
              };
            }
            return { stdout: "updated" };
          }),
        ),
      ),
    );
  });

  it.effect("accepts arbitrary driver-provided update lock keys", () => {
    const calls: Array<string> = [];
    return Effect.gen(function* () {
      const { registry } = yield* makeRegistry(baseProvider);
      const updater = yield* makeTestRunner({
        ...registry,
        getProviderMaintenanceCapabilitiesForInstance: (_instanceId, provider) =>
          Effect.succeed(
            makeProviderMaintenanceCapabilities({
              provider,
              packageName: "@openai/codex",
              updateExecutable: "npm",
              updateArgs: ["install", "-g", "@openai/codex@latest"],
              updateLockKey: "unknown-lock-key",
            }),
          ),
      });

      const result = yield* updater.updateProvider(CODEX_DRIVER);
      assert.strictEqual(result.providers[0]?.updateState?.status, "succeeded");
      assert.deepStrictEqual(calls, ["install -g @openai/codex@latest"]);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          layerNonWindowsPlatform,
          layerLatestVersionHttpClient("0.0.0"),
          layerMockSpawner((_command, args) => {
            calls.push(args.join(" "));
            return { stdout: "updated" };
          }),
        ),
      ),
    );
  });

  it.effect(
    "releases the running-provider marker when interrupted after queuing but before the lock run starts",
    () =>
      Effect.gen(function* () {
        const { registry } = yield* makeRegistry(baseProvider);
        let blockQueuedState = true;
        const queuedStateWrittenLatch: { resolve: () => void } = { resolve: () => {} };
        const releaseQueuedStateLatch: { resolve: () => void } = { resolve: () => {} };
        const queuedStateWritten = new Promise<void>((resolve) => {
          queuedStateWrittenLatch.resolve = resolve;
        });
        const releaseQueuedState = new Promise<void>((resolve) => {
          releaseQueuedStateLatch.resolve = resolve;
        });

        const updater = yield* makeTestRunner({
          ...registry,
          setProviderMaintenanceActionState: Effect.fn(
            "providerMaintenanceRunner.test.blockQueuedState",
          )(function* (input) {
            const providers = yield* registry.setProviderMaintenanceActionState(input);
            if (input.state?.status === "queued" && blockQueuedState) {
              queuedStateWrittenLatch.resolve();
              yield* Effect.promise(() => releaseQueuedState);
            }
            return providers;
          }),
        });

        // Only the regular check ends its update with itself; one a window asked for goes on.
        const first = yield* updater
          .updateProvider({
            provider: CODEX_DRIVER,
            instanceId: CODEX_INSTANCE_ID,
            automatic: { version: "0.0.1", current: "0.0.0" },
          })
          .pipe(Effect.forkScoped);
        yield* Effect.promise(() => queuedStateWritten);
        blockQueuedState = false;

        yield* Fiber.interrupt(first);
        releaseQueuedStateLatch.resolve();

        const second = yield* updater.updateProvider(CODEX_DRIVER).pipe(Effect.exit);
        assert.strictEqual(Exit.isSuccess(second), true);
        if (Exit.isSuccess(second)) {
          assert.strictEqual(second.value.providers[0]?.updateState?.status, "succeeded");
        }
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            layerNonWindowsPlatform,
            layerLatestVersionHttpClient("0.0.0"),
            layerMockSpawner(() => ({ stdout: "updated" })),
          ),
        ),
      ),
  );

  it.effect("resolves npm to a .cmd shim and routes through the shell on win32", () => {
    const captured: Array<{
      readonly command: string;
      readonly args: ReadonlyArray<string>;
      readonly shell: boolean | string | undefined;
    }> = [];
    return Effect.gen(function* () {
      const { registry } = yield* makeRegistry(baseProvider);
      const runner = yield* makeTestRunner(registry);

      const result = yield* runner.updateProvider(CODEX_DRIVER);

      // On win32, resolveSpawnCommand resolves `npm` to the `.cmd` shim and
      // routes the spawn through cmd.exe (shell: true) as one escaped line.
      assert.strictEqual(captured.length, 1);
      const call = captured[0];
      assert.ok(call, "expected the spawner to be invoked once");
      assert.strictEqual(
        call.command,
        '^"C:\\fake\\npm\\npm.cmd^" ^"install^" ^"-g^" ^"@openai/codex@latest^"',
      );
      assert.deepEqual(call.args, []);
      assert.strictEqual(call.shell, true);
      assert.strictEqual(result.providers[0]?.updateState?.status, "succeeded");
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.succeed(HostProcess.Platform, "win32"),
          Layer.succeed(HostProcess.Environment, {
            PATH: "C:\\fake\\npm",
            PATHEXT: ".COM;.EXE;.BAT;.CMD",
          }),
          Layer.succeed(SpawnExecutableResolution, (command) =>
            command === "npm" ? "C:\\fake\\npm\\npm.cmd" : undefined,
          ),
          layerLatestVersionHttpClient("0.0.0"),
          Layer.succeed(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make((command) => {
              const childProcess = command as unknown as {
                readonly command: string;
                readonly args: ReadonlyArray<string>;
                readonly options: { readonly shell?: boolean | string | undefined };
              };
              captured.push({
                command: childProcess.command,
                args: childProcess.args,
                shell: childProcess.options.shell,
              });
              return Effect.succeed(mockHandle({ stdout: "updated" }));
            }),
          ),
        ),
      ),
    );
  });
});

it.effect("refuses incompatible latest versions and unapproved or unpinnable targets", () => {
  const calls: string[] = [];
  const manifest: ModelManifest.ModelManifestData = {
    version: 1,
    currentModels: {},
    compatibility: [
      {
        driver: "codex",
        t3CodeRange: ">=0.0.42",
        recommendedVersion: "2.0.0",
        ranges: [
          { range: "=2.0.0", status: "supported" },
          { range: ">2.0.0", status: "broken" },
        ],
      },
    ],
  };
  return Effect.gen(function* () {
    const { registry, providersRef } = yield* makeRegistry();
    const pinnedCapabilities = makeProviderMaintenanceCapabilities({
      provider: CODEX_DRIVER,
      packageName: "@openai/codex",
      updateExecutable: "npm",
      updateArgs: ["install", "-g", "@openai/codex@latest"],
      updateLockKey: "npm-global:/fixture",
    });
    const updater = yield* makeTestRunner(
      {
        ...registry,
        getProviderMaintenanceCapabilitiesForInstance: () => Effect.succeed(pinnedCapabilities),
      },
      manifest,
    );
    for (const targetVersion of [undefined, "", "1.0.0", "2.0.0; echo unsafe"]) {
      const result = yield* updater.updateProvider({
        provider: CODEX_DRIVER,
        ...(targetVersion !== undefined ? { targetVersion } : {}),
      });
      assert.strictEqual(result.providers[0]?.updateState?.status, "failed");
    }
    assert.deepStrictEqual(calls, []);
    yield* Ref.update(providersRef, (providers) =>
      providers.map((entry) => ({ ...entry, version: "2.0.0" })),
    );
    const installed = yield* updater.updateProvider({
      provider: CODEX_DRIVER,
      targetVersion: "2.0.0",
    });
    assert.deepStrictEqual(calls, ["install -g @openai/codex@2.0.0"]);
    assert.strictEqual(installed.providers[0]?.updateState?.status, "succeeded");
    yield* Ref.update(providersRef, (providers) =>
      providers.map((entry) => ({ ...entry, version: "1.0.0" })),
    );
    const unchanged = yield* updater.updateProvider({
      provider: CODEX_DRIVER,
      targetVersion: "2.0.0",
    });
    assert.strictEqual(unchanged.providers[0]?.updateState?.status, "unchanged");
    const nativeUpdater = yield* makeTestRunner(
      {
        ...registry,
        getProviderMaintenanceCapabilitiesForInstance: () =>
          Effect.succeed({
            ...pinnedCapabilities,
            update: { ...pinnedCapabilities.update!, lockKey: "codex-native" },
          }),
      },
      manifest,
    );
    const refused = yield* nativeUpdater.updateProvider({
      provider: CODEX_DRIVER,
      targetVersion: "2.0.0",
    });
    assert.strictEqual(refused.providers[0]?.updateState?.status, "failed");
    assert.strictEqual(calls.length, 2);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        layerNonWindowsPlatform,
        layerLatestVersionHttpClient("3.0.0"),
        layerMockSpawner((_command, args) => {
          calls.push(args.join(" "));
          return { stdout: "installed" };
        }),
      ),
    ),
  );
});

it.effect("runs a managed installer only after the selected instance update is requested", () =>
  Effect.gen(function* () {
    const target = ProviderInstanceId.make("managed-kimi");
    const sibling = ProviderInstanceId.make("managed-vibe");
    const driver = ProviderDriverKind.make("acpRegistry");
    const initial = [
      { ...baseNativeCliProvider, instanceId: target, driver, version: "1.0.0" },
      { ...baseNativeCliProvider, instanceId: sibling, driver, version: "1.0.0" },
    ];
    const { registry, providersRef } = yield* makeRegistry(initial);
    let installs = 0;
    const capabilities: ProviderMaintenanceCapabilities = {
      provider: driver,
      packageName: null,
      latestVersion: "2.0.0",
      update: {
        command: "Update from ACP Registry",
        executable: "ACP Registry",
        args: [],
        lockKey: "managed-kimi",
        run: Effect.sync(() => {
          installs++;
        }).pipe(
          Effect.andThen(
            Ref.update(providersRef, (providers) =>
              providers.map((provider) =>
                provider.instanceId === target ? { ...provider, version: "2.0.0" } : provider,
              ),
            ),
          ),
        ),
      },
    };
    const runner = yield* makeTestRunner({
      ...registry,
      getProviderMaintenanceCapabilitiesForInstance: () => Effect.succeed(capabilities),
    });
    assert.strictEqual(installs, 0);
    const result = yield* runner.updateProvider({ provider: driver, instanceId: target });
    assert.strictEqual(installs, 1);
    assert.strictEqual(
      result.providers.find((provider) => provider.instanceId === target)?.updateState?.status,
      "succeeded",
    );
    assert.strictEqual(
      result.providers.find((provider) => provider.instanceId === sibling)?.version,
      "1.0.0",
    );
    assert.strictEqual(
      result.providers.find((provider) => provider.instanceId === sibling)?.updateState,
      undefined,
    );
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        layerNonWindowsPlatform,
        layerLatestVersionHttpClient("2.0.0"),
        layerMockSpawner(() => {
          throw new Error("Managed installers must not spawn a shell command");
        }),
      ),
    ),
  ),
);

it.effect("an update goes on when the window that asked for it is closed", () =>
  Effect.gen(function* () {
    const { registry, updateStatesRef } = yield* makeRegistry(baseNativeCliProvider);
    const capabilities = lifecycleFor(NATIVE_CLI_DRIVER);
    const installing = yield* Deferred.make<void>();
    const download = yield* Deferred.make<void>();
    const finished = yield* Deferred.make<void>();
    const runner = yield* makeTestRunner({
      ...registry,
      getProviderMaintenanceCapabilitiesForInstance: () =>
        Effect.succeed({
          ...capabilities,
          update: {
            ...capabilities.update!,
            run: Deferred.succeed(installing, undefined).pipe(
              Effect.andThen(Deferred.await(download)),
            ),
          },
        }),
      setProviderMaintenanceActionState: (input) =>
        registry
          .setProviderMaintenanceActionState(input)
          .pipe(
            Effect.tap(() =>
              input.state?.finishedAt ? Deferred.succeed(finished, undefined) : Effect.void,
            ),
          ),
    });
    const window = yield* runner.updateProvider(NATIVE_CLI_DRIVER).pipe(Effect.forkScoped);
    yield* Deferred.await(installing);
    yield* Fiber.interrupt(window);
    yield* Deferred.succeed(download, undefined);
    yield* Deferred.await(finished).pipe(TestClock.withLive, Effect.timeout("10 seconds"));
    assert.strictEqual((yield* Ref.get(updateStatesRef)).at(-1)?.status, "succeeded");
  }).pipe(
    Effect.provide([
      layerNonWindowsPlatform,
      layerLatestVersionHttpClient("0.0.0"),
      layerMockSpawner(() => {
        throw new Error("Unexpected shell command");
      }),
    ]),
  ),
);

it.effect("reports managed installer failures without marking the update successful", () =>
  Effect.gen(function* () {
    const { registry } = yield* makeRegistry(baseNativeCliProvider);
    const capabilities = lifecycleFor(NATIVE_CLI_DRIVER);
    const runner = yield* makeTestRunner({
      ...registry,
      getProviderMaintenanceCapabilitiesForInstance: () =>
        Effect.succeed({
          ...capabilities,
          update: {
            ...capabilities.update!,
            run: Effect.fail(
              new ServerProviderUpdateError({
                provider: NATIVE_CLI_DRIVER,
                reason: "Checksum verification failed",
              }),
            ),
          },
        }),
    });
    const result = yield* runner.updateProvider(NATIVE_CLI_DRIVER);
    assert.strictEqual(result.providers[0]?.updateState?.status, "failed");
    assert.ok(result.providers[0]?.updateState?.message?.includes("Checksum verification failed"));
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        layerNonWindowsPlatform,
        layerLatestVersionHttpClient("2.0.0"),
        layerMockSpawner(() => {
          throw new Error("Unexpected shell command");
        }),
      ),
    ),
  ),
);

it.effect(
  "checks once per shared installer, never downgrades, and waits for the other account's live turn",
  () =>
    Effect.gen(function* () {
      const other = ProviderInstanceId.make("codex_second");
      const { registry } = yield* makeRegistry([
        baseProvider,
        { ...baseProvider, instanceId: other },
      ]);
      const updates: string[] = [];
      let enabled = true,
        automatic = true,
        busy = true,
        allowDuringUse = false,
        latest = "0.0.1";
      const probe = () => {
        const caps = lifecycleFor(CODEX_DRIVER);
        return Effect.succeed({
          ...caps,
          latestVersion: latest,
          update: {
            ...caps.update!,
            allowDuringUse,
            installation: {
              key: "stub",
              root: "/__missing_harness_test__",
              entry: "/bin/no-launch",
              check: async () => {
                throw Error("unexpected");
              },
            },
          },
        });
      };
      const check = () =>
        ProviderMaintenanceRunner.checkInstalledHarnesses(
          {
            ...registry,
            activeHarnesses: Effect.sync(() => (busy ? [other] : [])),
            getProviderMaintenanceCapabilitiesForInstance: probe,
          },
          {
            updateProvider: (target) =>
              Effect.sync(() => {
                assert.ok(typeof target !== "string" && target.automatic);
                updates.push(target.instanceId!);
                return { providers: [baseProvider] };
              }),
          },
          { enabled: Effect.succeed(enabled), automatic: Effect.succeed(automatic) },
        );
      assert.deepStrictEqual([...(yield* check())], [CODEX_INSTANCE_ID]);
      assert.deepStrictEqual(updates, []);
      busy = false;
      yield* check();
      assert.deepStrictEqual(updates, [CODEX_INSTANCE_ID]);
      latest = "0.0.0";
      yield* check();
      latest = "0.0.1";
      enabled = false;
      yield* check();
      enabled = true;
      automatic = false;
      yield* check();
      assert.deepStrictEqual(updates, [CODEX_INSTANCE_ID]);
      automatic = true;
      busy = true;
      allowDuringUse = true;
      yield* check();
      assert.deepStrictEqual(updates, [CODEX_INSTANCE_ID, CODEX_INSTANCE_ID]);
      assert.strictEqual(
        ProviderMaintenanceRunner.isNewRelease(lifecycleFor(CODEX_DRIVER), "2.0.21", "1.0.112"),
        false,
      );
      assert.strictEqual(
        ProviderMaintenanceRunner.isNewRelease(lifecycleFor(CODEX_DRIVER), "unknown", "1.0.112"),
        false,
      );
      assert.strictEqual(
        ProviderMaintenanceRunner.isHarnessBusy(CODEX_DRIVER, [baseProvider], null),
        true,
      );
    }).pipe(Effect.provide([ProviderLatestVersions.layer, layerLatestVersionHttpClient("0.0.1")])),
);

it.effect("looks again at a program that came back since its last check, and updates it", () =>
  Effect.gen(function* () {
    const gone = { ...baseProvider, installed: false, version: null };
    const { registry } = yield* makeRegistry(gone);
    const checked: string[] = [];
    const updates: string[] = [];
    let installedVersion: string | null = null;
    const check = ProviderMaintenanceRunner.checkInstalledHarnesses(
      {
        ...registry,
        activeHarnesses: Effect.succeed([]),
        refreshInstance: (id) =>
          Effect.sync(() => {
            checked.push(id);
            return [{ ...gone, installed: true, version: installedVersion }];
          }),
        getProviderMaintenanceCapabilitiesForInstance: () => {
          const caps = lifecycleFor(CODEX_DRIVER);
          return Effect.succeed({
            ...caps,
            installedVersion,
            latestVersion: "0.0.1",
            update: {
              ...caps.update!,
              installation: {
                key: "stub",
                root: "/__missing_harness_test__",
                entry: "/bin/no-launch",
                check: async () => {},
              },
            },
          });
        },
      },
      {
        updateProvider: (target) =>
          Effect.sync(() => {
            assert.ok(typeof target !== "string");
            updates.push(target.instanceId!);
            return { providers: [baseProvider] };
          }),
      },
      { enabled: Effect.succeed(true), automatic: Effect.succeed(true) },
    );
    yield* check;
    assert.deepStrictEqual([checked, updates], [[], []]);
    installedVersion = "0.0.0";
    yield* check;
    assert.deepStrictEqual([checked, updates], [[CODEX_INSTANCE_ID], [CODEX_INSTANCE_ID]]);
  }).pipe(Effect.provide([ProviderLatestVersions.layer, layerLatestVersionHttpClient("0.0.1")])),
);

it.effect("a failed update is not held against a program somebody updated by hand", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { registry } = yield* makeRegistry(baseProvider);
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "runner-by-hand-" });
    const entry = path.join(root, "tool");
    yield* fs.writeFileString(entry, "#!/bin/sh\n");
    yield* fs.chmod(entry, 0o700);
    const installation: ProviderInstallation = {
      key: "by-hand",
      root: path.join(root, "releases"),
      entry,
      stage: async () => {
        throw new Error("no space left on device");
      },
      check: async () => {},
    };
    let installedVersion = "0.0.0";
    const mockedRegistry = {
      ...registry,
      getProviderMaintenanceCapabilitiesForInstance: () => {
        const caps = lifecycleFor(CODEX_DRIVER);
        return Effect.succeed({
          ...caps,
          installedVersion,
          latestVersion: "0.0.1",
          update: { ...caps.update!, allowDuringUse: true, installation },
        });
      },
    };
    const runner = yield* makeTestRunner(mockedRegistry);
    const check = ProviderMaintenanceRunner.checkInstalledHarnesses(mockedRegistry, runner, {
      enabled: Effect.succeed(true),
      automatic: Effect.succeed(true),
    });
    const shown = registry.getProviders.pipe(
      Effect.map((providers) => providers[0]?.updateState?.status),
    );
    yield* check;
    assert.strictEqual(yield* shown, "failed");
    yield* check;
    assert.strictEqual(yield* shown, "failed");
    installedVersion = "0.0.1";
    yield* check;
    assert.strictEqual(yield* shown, undefined);
    // Nor does the record bring it back.
    yield* check;
    assert.strictEqual(yield* shown, undefined);
  }).pipe(
    Effect.scoped,
    Effect.provide([
      NodeServices.layer,
      layerNonWindowsPlatform,
      ProviderLatestVersions.layer,
      layerLatestVersionHttpClient("0.0.1"),
      layerMockSpawner(() => {
        throw new Error("unexpected command");
      }),
    ]),
  ),
);

it.effect("updating one of two accounts on the same program settles both", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const other = ProviderInstanceId.make("codex_second");
    const { registry } = yield* makeRegistry([
      baseProvider,
      { ...baseProvider, instanceId: other },
    ]);
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "runner-shared-" });
    const entry = path.join(root, "tool");
    yield* fs.writeFileString(entry, "0.0.0");
    const installation: ProviderInstallation = {
      key: "shared-tool",
      root: path.join(root, "releases"),
      entry,
      stage: async (folder, version) => {
        const file = path.join(folder, "tool");
        await NodeFSP.writeFile(file, version);
        return file;
      },
      check: async () => {},
    };
    const noted: Array<readonly [string, string | null | undefined]> = [];
    let otherRead = yield* Deferred.make<void>();
    const shared: ProviderRegistry.ProviderRegistry["Service"] = {
      ...registry,
      getProviderMaintenanceCapabilitiesForInstance: () =>
        fs.readFileString(entry).pipe(
          Effect.orDie,
          Effect.map((installedVersion) => {
            const caps = lifecycleFor(CODEX_DRIVER);
            return {
              ...caps,
              installedVersion,
              latestVersion: "0.0.1",
              update: { ...caps.update!, allowDuringUse: true, installation },
            };
          }),
        ),
      noteRelease: (id, capabilities) =>
        Effect.sync(() => {
          noted.push([id, capabilities.installedVersion]);
        }),
      refreshHarnessModels: (id) =>
        Effect.suspend(() => {
          return id === other ? Deferred.succeed(otherRead, undefined) : Effect.void;
        }).pipe(Effect.asVoid),
    };
    const runner = yield* makeTestRunner(shared);
    const update = (instanceId: ProviderInstanceId) =>
      runner
        .updateProvider({ provider: CODEX_DRIVER, instanceId })
        .pipe(
          Effect.map(
            ({ providers }) => providers.find((p) => p.instanceId === instanceId)?.updateState,
          ),
        );
    // "Update all" sends both at once. The second one waits, and finds the program updated.
    const [first, second] = yield* Effect.all([update(CODEX_INSTANCE_ID), update(other)], {
      concurrency: "unbounded",
    });
    assert.deepStrictEqual([first?.status, second?.status], ["succeeded", "succeeded"]);
    assert.ok(first?.undoId && second?.undoId);
    const undone = yield* runner.updateProvider({
      provider: CODEX_DRIVER,
      instanceId: other,
      undoId: second.undoId,
    });
    assert.strictEqual(yield* fs.readFileString(entry), "0.0.0");
    assert.deepStrictEqual(
      undone.providers.map((p) => p.updateState?.undoId),
      [undefined, undefined],
    );
    // Repeat the update before testing a replacement by hand.
    yield* update(CODEX_INSTANCE_ID);
    yield* update(other);
    // A replacement by hand at the same version is no longer the verified installation.
    yield* fs.remove(entry);
    yield* fs.writeFileString(entry, "0.0.1");
    yield* ProviderMaintenanceRunner.checkInstalledHarnesses(shared, runner, {
      enabled: Effect.succeed(true),
      automatic: Effect.succeed(false),
    });
    assert.deepStrictEqual(
      (yield* shared.getProviders).map((p) => p.updateState?.undoId),
      [undefined, undefined],
    );
    noted.length = 0;
    otherRead = yield* Deferred.make<void>();

    // With only one asked for, the other card does not wait for the next check either.
    yield* fs.remove(entry);
    yield* fs.writeFileString(entry, "0.0.0");
    yield* fs.remove(path.join(installation.root, "shared-tool.json"));
    assert.strictEqual((yield* update(CODEX_INSTANCE_ID))?.status, "succeeded");
    assert.deepInclude(noted, [other, "0.0.1"]);
    yield* Deferred.await(otherRead);
    // And one that was updated by hand is not told that it still needs an update.
    yield* fs.remove(path.join(installation.root, "shared-tool.json"));
    assert.strictEqual((yield* update(other))?.status, "succeeded");
  }).pipe(
    Effect.scoped,
    Effect.provide([
      NodeServices.layer,
      layerNonWindowsPlatform,
      ProviderLatestVersions.layer,
      layerLatestVersionHttpClient("0.0.1"),
      layerMockSpawner(() => {
        throw new Error("unexpected command");
      }),
    ]),
  ),
);

/** Two accounts on one program whose download goes wrong until `download` says otherwise. */
const unreachableRelease = Effect.fnUntraced(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const other = ProviderInstanceId.make("codex_second");
  const mine = { ...baseProvider, displayName: "Codex", automaticUpdates: true };
  const { registry, updateStatesRef } = yield* makeRegistry([mine, { ...mine, instanceId: other }]);
  const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "runner-offline-" }));
  const entry = path.join(root, "tool");
  yield* fs.writeFileString(entry, "0.0.0");
  const downloads: string[] = [];
  const trouble = { error: new Error("Could not reach the npm registry.") };
  const installation: ProviderInstallation = {
    key: "offline",
    root: path.join(root, "releases"),
    entry,
    stage: async (_folder, version) => {
      downloads.push(version);
      throw trouble.error;
    },
    check: async () => {},
  };
  const caps = lifecycleFor(CODEX_DRIVER);
  const shared: ProviderRegistry.ProviderRegistry["Service"] = {
    ...registry,
    getProviderMaintenanceCapabilitiesForInstance: () =>
      Effect.succeed({
        ...caps,
        installedVersion: "0.0.0",
        latestVersion: "0.0.1",
        update: { ...caps.update!, allowDuringUse: true, installation },
      }),
  };
  const record = path.join(installation.root, "offline.json");
  return {
    other,
    updateStatesRef,
    record,
    downloads,
    trouble,
    shared,
    /** As if the last try was that long ago. */
    age: (minutes: number) =>
      fs.readFileString(record).pipe(
        Effect.flatMap((text) => {
          const saved = JSON.parse(text);
          const at = DateTime.formatIso(
            DateTime.subtract(DateTime.makeUnsafe(saved.at), { minutes }),
          );
          return fs.writeFileString(record, JSON.stringify({ ...saved, at }), { mode: 0o600 });
        }),
      ),
    told: registry.getProviders.pipe(
      Effect.map((providers) => providers.map(({ updateState }) => updateState?.message)),
    ),
  };
});
const layerOffline = Layer.mergeAll(
  NodeServices.layer,
  layerNonWindowsPlatform,
  ProviderLatestVersions.layer,
  layerLatestVersionHttpClient("0.0.1"),
).pipe(
  Layer.merge(
    layerMockSpawner(() => {
      throw new Error("unexpected command");
    }),
  ),
);

it.effect("a manual check with an offline publisher does not claim there is no update", () =>
  Effect.gen(function* () {
    const { shared, downloads } = yield* unreachableRelease();
    const runner = yield* makeTestRunner({
      ...shared,
      getProviderMaintenanceCapabilitiesForInstance: (...args) =>
        shared
          .getProviderMaintenanceCapabilitiesForInstance(...args)
          .pipe(Effect.map((caps) => ({ ...caps, latestVersion: null }))),
    });
    const { providers } = yield* runner.updateProvider(CODEX_DRIVER);
    assert.strictEqual(providers[0]?.updateState?.status, "failed");
    assert.include(providers[0]?.updateState?.message ?? "", "check the latest");
    assert.deepStrictEqual(downloads, []);
  }).pipe(Effect.scoped, Effect.provide(layerOffline)),
);

it.effect("an unreadable receipt tells the owner once and the warning clears after repair", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const { shared, record, updateStatesRef, told, downloads } = yield* unreachableRelease();
    const runner = yield* makeTestRunner(shared);
    const pass = ProviderMaintenanceRunner.checkInstalledHarnesses(shared, runner, {
      enabled: Effect.succeed(true),
      automatic: Effect.succeed(true),
    });
    yield* pass;
    const saved = yield* fs.readFileString(record);
    yield* fs.writeFileString(record, "{");
    yield* pass;
    const first = yield* Ref.get(updateStatesRef);
    assert.include((yield* told)[0] ?? "", "update record");
    yield* pass;
    assert.strictEqual((yield* Ref.get(updateStatesRef)).length, first.length);
    assert.deepStrictEqual(downloads, ["0.0.1"]);
    assert.strictEqual(yield* fs.readFileString(record), "{");
    yield* fs.writeFileString(record, saved);
    yield* pass;
    assert.deepStrictEqual(yield* told, [undefined, undefined]);
  }).pipe(Effect.scoped, Effect.provide(layerOffline)),
);

it.effect("shows a permissions failure on the first automatic download", () =>
  Effect.gen(function* () {
    const { shared, trouble, told } = yield* unreachableRelease();
    trouble.error = Object.assign(new Error("permission denied"), { code: "EACCES" });
    const runner = yield* makeTestRunner(shared);
    yield* ProviderMaintenanceRunner.checkInstalledHarnesses(shared, runner, {
      enabled: Effect.succeed(true),
      automatic: Effect.succeed(true),
    });
    assert.include((yield* told)[0] ?? "", "permission");
  }).pipe(Effect.scoped, Effect.provide(layerOffline)),
);

it.effect("an automatic update that heals by itself is told only once it failed again", () =>
  Effect.gen(function* () {
    const { shared, downloads, trouble, age, told } = yield* unreachableRelease();
    const pass = Effect.gen(function* () {
      // A new runner each time: what was told does not depend on one server's memory.
      const runner = yield* makeTestRunner(shared);
      yield* ProviderMaintenanceRunner.checkInstalledHarnesses(shared, runner, {
        enabled: Effect.succeed(true),
        automatic: Effect.succeed(true),
      });
    });
    yield* pass;
    yield* pass;
    assert.deepStrictEqual(downloads, ["0.0.1"]);
    assert.deepStrictEqual(yield* told, [undefined, undefined]);
    yield* age(31);
    yield* pass;
    assert.deepStrictEqual(downloads, ["0.0.1", "0.0.1"]);
    assert.include((yield* told)[0] ?? "", "SSHCode tries again by itself.");

    // A full disk does not heal without the owner.
    yield* age(24 * 60 + 1);
    trouble.error = Object.assign(new Error("write"), { code: "ENOSPC" });
    yield* pass;
    assert.include((yield* told)[0] ?? "", "Free some space");
  }).pipe(Effect.scoped, Effect.provide(layerOffline)),
);

it.effect(
  "a release that fails for one account is not tried again for the next on that program",
  () =>
    Effect.gen(function* () {
      const { shared, downloads, told, other } = yield* unreachableRelease();
      const runner = yield* makeTestRunner(shared);
      const update = (instanceId: ProviderInstanceId) =>
        runner.updateProvider({ provider: CODEX_DRIVER, instanceId });
      // "Update all" sends both at once.
      yield* Effect.all([update(CODEX_INSTANCE_ID), update(other)], { concurrency: "unbounded" });
      assert.deepStrictEqual(downloads, ["0.0.1"]);
      const [first, second] = yield* told;
      assert.include(first ?? "", "Could not reach the npm registry");
      assert.strictEqual(second, first);
      // Asked for afterwards, it is a new try.
      yield* update(other);
      assert.deepStrictEqual(downloads, ["0.0.1", "0.0.1"]);
    }).pipe(Effect.scoped, Effect.provide(layerOffline)),
);

it.effect.each([{ latestVersion: null }, { latestVersion: "0.0.1" }, { latestVersion: "0.0.2" }])(
  "a manual retry finishes a cut switch before comparing versions (latest $latestVersion)",
  ({ latestVersion }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { registry } = yield* makeRegistry();
      const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "runner-cut-" }));
      const entry = path.join(root, "tool");
      yield* fs.writeFileString(entry, "0.0.0");
      const stop = new AbortController();
      const downloads: string[] = [];
      const installation: ProviderInstallation = {
        key: "cut",
        root: path.join(root, "releases"),
        entry,
        stage: async (folder, version) => {
          downloads.push(version);
          const file = path.join(folder, "tool");
          await NodeFSP.writeFile(file, version);
          return file;
        },
        check: async (file, version) => {
          if (file === entry && version === "0.0.1") {
            stop.abort();
            throw new Error("cannot start");
          }
          assert.strictEqual(await NodeFSP.readFile(file, "utf8"), version);
        },
      };
      // The process stops just after the switch. Only the next server sees the startup failure.
      const cut = yield* Effect.tryPromise(() =>
        installRelease(
          installation,
          "0.0.0",
          "0.0.1",
          async () => {},
          AbortSignal.timeout(12000),
          stop.signal,
        ),
      ).pipe(Effect.flip);
      assert.instanceOf(cut.cause, HarnessUpdateDeferredError);
      const runner = yield* makeTestRunner({
        ...registry,
        getProviderMaintenanceCapabilitiesForInstance: () =>
          fs.readFileString(entry).pipe(
            Effect.orDie,
            Effect.map((installedVersion) => {
              const caps = lifecycleFor(CODEX_DRIVER);
              return {
                ...caps,
                installedVersion,
                latestVersion,
                update: { ...caps.update!, installation },
              };
            }),
          ),
      });
      const response = yield* runner.updateProvider(CODEX_DRIVER);
      assert.strictEqual(yield* fs.readFileString(entry), "0.0.0");
      assert.deepStrictEqual(downloads, ["0.0.1"]);
      assert.strictEqual(
        (yield* Effect.promise(() => lastUpdate(installation)))?.phase,
        "restored",
      );
      assert.include(response.providers[0]?.updateState?.message ?? "", "Restored 0.0.0");
    }).pipe(
      Effect.scoped,
      Effect.provide([
        NodeServices.layer,
        layerNonWindowsPlatform,
        layerLatestVersionHttpClient("0.0.1"),
        layerMockSpawner(() => {
          throw new Error("unexpected command");
        }),
      ]),
    ),
);

it.effect("rechecks a pending unattended install under the Settings lock", () =>
  Effect.gen(function* () {
    const { registry } = yield* makeRegistry(baseProvider);
    const runner = yield* makeTestRunner({
      ...registry,
      activeHarnesses: Effect.succeed([CODEX_INSTANCE_ID]),
    });
    const response = yield* runner.updateProvider({
      provider: CODEX_DRIVER,
      instanceId: CODEX_INSTANCE_ID,
      automatic: { version: "0.0.1", current: "0.0.0" },
    });
    assert.strictEqual(response.providers[0]?.updateState?.status, "unchanged");
  }).pipe(
    Effect.provide([
      layerNonWindowsPlatform,
      layerLatestVersionHttpClient("0.0.1"),
      layerMockSpawner(() => {
        throw new Error("busy update launched");
      }),
    ]),
  ),
);

it.effect(
  "refreshes plan model lists first, skips repeated post-install probes, and rechecks only on actual releases",
  () =>
    Effect.gen(function* () {
      const observed = ProviderMaintenanceRunner.observeHarnessReleases();
      observed.note(CODEX_INSTANCE_ID, "0.1.0");
      assert.strictEqual(observed.changed(), false);
      observed.note(CODEX_INSTANCE_ID, "0.2.0");
      observed.note(CODEX_INSTANCE_ID, "0.2.0");
      assert.strictEqual(observed.changed(), true);
      assert.strictEqual(observed.changed(), false);
      assert.strictEqual(ProviderMaintenanceRunner.harnessCheckInterval, 1_800_000);
      const fresh = ProviderInstanceId.make("already_fresh");
      const gateway = ProviderInstanceId.make("opencode");
      const order: ProviderInstanceId[] = [];
      yield* ProviderMaintenanceRunner.refreshHarnessCatalogs(
        {
          getProviders: Effect.succeed([
            { ...baseProvider, instanceId: gateway, driver: OPENCODE_DRIVER },
            baseProvider,
            { ...baseProvider, instanceId: fresh },
            { ...baseProvider, enabled: false },
          ]),
          refreshHarnessModels: (id) =>
            Effect.sync(() => {
              order.push(id);
            }),
        },
        new Set([fresh]),
      );
      assert.deepStrictEqual(order, [CODEX_INSTANCE_ID, gateway]);
    }),
);

it.effect(
  "an unchanged automatic catalog check leaves a quiet provider on its longer interval",
  () =>
    Effect.gen(function* () {
      let checks = 0;
      let snapshot = baseProvider;
      const provider = yield* makeManagedServerProvider({
        resolveMaintenance: () => Effect.succeed(lifecycleFor(CODEX_DRIVER)),
        getSettings: Effect.succeed({}),
        streamSettings: Stream.empty,
        haveSettingsChanged: () => false,
        initialSnapshot: () => Effect.succeed(baseProvider),
        checkProvider: Effect.sync(() => {
          checks++;
          return snapshot;
        }),
        refreshInterval: Duration.minutes(5),
      });
      const automatic = ProviderMaintenanceRunner.refreshHarnessCatalogs(
        {
          getProviders: Effect.succeed([baseProvider]),
          refreshHarnessModels: () => provider.refresh.pipe(Effect.asVoid),
        },
        new Set(),
      );
      // Startup and two unchanged timer checks. The next one is due at 35 minutes.
      yield* TestClock.adjust("16 minutes");
      assert.equal(checks, 3);
      yield* automatic;
      assert.equal(checks, 4);
      yield* TestClock.adjust("6 minutes");
      assert.equal(checks, 4);
      snapshot = { ...baseProvider, version: "2.0.0" };
      yield* automatic;
      assert.equal(checks, 5);
      yield* TestClock.adjust("5 minutes");
      assert.equal(checks, 6);
      yield* provider.refresh;
      yield* TestClock.adjust("5 minutes");
      assert.equal(checks, 8);
    }).pipe(Effect.provide(TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer)))),
);

it.effect("defers an automatic update without failing when staging reports busy", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { registry } = yield* makeRegistry(baseProvider);
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "runner-busy-" });
    const entry = path.join(root, "tool");
    yield* fs.writeFileString(entry, "#!/bin/sh\n");
    yield* fs.chmod(entry, 0o700);
    const installation: ProviderInstallation = {
      key: "busy-tool",
      root: path.join(root, "releases"),
      entry,
      sourceChecks: () => [],
      stage: async () => {
        throw new HarnessUpdateDeferredError("Another update is running on Tower.");
      },
      check: async () => {},
    };
    const caps: ProviderMaintenanceCapabilities = {
      ...lifecycleFor(CODEX_DRIVER),
      installedVersion: "0.0.0",
      latestVersion: "0.0.1",
      update: {
        ...lifecycleFor(CODEX_DRIVER).update!,
        allowDuringUse: true,
        installation,
      },
    };
    const mockedRegistry = {
      ...registry,
      getProviderMaintenanceCapabilitiesForInstance: () => Effect.succeed(caps),
    };
    const runner = yield* makeTestRunner(mockedRegistry);
    const deferred = yield* ProviderMaintenanceRunner.checkInstalledHarnesses(
      mockedRegistry,
      runner,
      { enabled: Effect.succeed(true), automatic: Effect.succeed(true) },
    );
    assert.deepStrictEqual([...deferred], [CODEX_INSTANCE_ID]);
    const state = (yield* registry.getProviders)[0]?.updateState;
    assert.strictEqual(state?.status, "unchanged");
    assert.strictEqual(state?.message, "Another update is running on Tower.");
  }).pipe(
    Effect.scoped,
    Effect.provide([
      NodeServices.layer,
      layerNonWindowsPlatform,
      ProviderLatestVersions.layer,
      layerLatestVersionHttpClient("0.0.1"),
      layerMockSpawner(() => {
        throw new Error("unexpected command");
      }),
    ]),
  ),
);

it.effect.each([true, false])(
  "the Mac app checks for new releases only when enabled (%s) and never starts an install",
  (enabled) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "runner-releases-" });
      const config = yield* ServerConfig.ServerConfig.pipe(
        Effect.provide(ServerConfig.layerTest(home, home)),
      );
      const { registry } = yield* makeRegistry();
      const caps = lifecycleFor(CODEX_DRIVER);
      const releases: Array<string | null> = [];
      const checked = yield* Queue.unbounded<void>();
      const awaitCheck = Queue.take(checked).pipe(Effect.timeout("5 seconds"), TestClock.withLive);
      let attempts = 0;
      yield* ProviderMaintenanceRunner.startProviderUpdateChecks({
        updateProvider: () =>
          Effect.sync(() => {
            attempts++;
            return { providers: [baseProvider] };
          }),
      }).pipe(
        Effect.provideService(ProviderRegistry.ProviderRegistry, {
          ...registry,
          getProviderMaintenanceCapabilitiesForInstance: () =>
            Effect.succeed({
              ...caps,
              installedVersion: "0.0.0",
              latestVersion: "0.0.1",
              update: {
                ...caps.update!,
                installation: {
                  key: "stub",
                  root: home,
                  entry: home + "/unused",
                  check: async () => {},
                },
              },
            }),
          refreshModelMetadata: Queue.offer(checked, undefined).pipe(Effect.asVoid),
          noteRelease: (_id, _source, latest) =>
            Effect.sync(() => {
              releases.push(latest);
            }),
        }),
        Effect.provideService(ServerConfig.ServerConfig, { ...config, mode: "desktop" }),
        Effect.provide([
          ModelManifest.layerTest,
          ServerSettings.layerTest({ enableProviderUpdateChecks: enabled }),
        ]),
        Effect.provideService(HostProcess.Platform, "darwin"),
        Effect.provideService(HostProcess.Environment, {}),
      );
      yield* TestClock.adjust("30 seconds");
      if (enabled) yield* awaitCheck;
      yield* TestClock.adjust("30 minutes");
      if (enabled) yield* awaitCheck;
      assert.deepStrictEqual(releases, enabled ? ["0.0.1", "0.0.1"] : []);
      assert.strictEqual(attempts, 0);
    }).pipe(
      Effect.scoped,
      Effect.provide([
        NodeServices.layer,
        ProviderLatestVersions.layer,
        layerLatestVersionHttpClient("0.0.1"),
      ]),
    ),
);

it.effect.each([0, 86_400_000])("keeps polling after an error and a %i ms clock setback", (back) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "runner-loop-" });
    const { registry } = yield* makeRegistry([]);
    const looks = yield* Queue.unbounded<number>();
    const server = yield* Scope.make();
    let count = 0;
    const clock = yield* Clock.Clock;
    const wall = () => clock.currentTimeMillisUnsafe() - (count === 0 ? 0 : back);
    const config = yield* ServerConfig.ServerConfig.pipe(
      Effect.provide(ServerConfig.layerTest(home, home)),
    );
    yield* ProviderMaintenanceRunner.startProviderUpdateChecks({
      updateProvider: () => Effect.die("nothing to update"),
    }).pipe(
      Effect.provideService(ProviderRegistry.ProviderRegistry, {
        ...registry,
        getProviders: Effect.suspend(() => {
          Queue.offerUnsafe(looks, ++count);
          return count === 1 ? Effect.die(new Error("unreadable")) : Effect.succeed([]);
        }),
      }),
      Effect.provideService(ServerConfig.ServerConfig, {
        ...config,
        mode: "desktop",
      }),
      Effect.provide([ModelManifest.layerTest, ServerSettings.layerTest()]),
      Effect.provideService(HostProcess.Platform, "darwin"),
      Effect.provideService(HostProcess.Environment, {}),
      Effect.provideService(HostProcess.HomeDirectory, home),
      Effect.provideService(Clock.Clock, {
        ...clock,
        currentTimeMillisUnsafe: wall,
        currentTimeMillis: Effect.sync(wall),
      }),
      Scope.provide(server),
    );
    yield* TestClock.adjust("30 seconds");
    assert.strictEqual(
      yield* Queue.take(looks).pipe(Effect.timeout("5 seconds"), TestClock.withLive),
      1,
    );
    yield* TestClock.adjust("31 minutes");
    const next = yield* Queue.take(looks).pipe(
      Effect.timeoutOption("5 seconds"),
      TestClock.withLive,
    );
    assert.deepStrictEqual(next, Option.some(2));
    // Stopping the server ends it.
    yield* Scope.close(server, Exit.void);
    yield* TestClock.adjust("2 hours");
    assert.strictEqual(yield* Queue.size(looks), 0);
  }).pipe(
    Effect.scoped,
    Effect.provide([
      NodeServices.layer,
      ProviderLatestVersions.layer,
      layerLatestVersionHttpClient("0.0.1"),
    ]),
  ),
);

it.effect("a stopping server ends the install under way instead of waiting for it", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { registry } = yield* makeRegistry(baseProvider);
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "runner-stop-" });
    const entry = path.join(root, "tool");
    yield* fs.writeFileString(entry, "#!/bin/sh\n");
    const staging = yield* Deferred.make<void>();
    const update = lifecycleFor(CODEX_DRIVER).update!;
    const installation: ProviderInstallation = {
      key: "endless-tool",
      root: path.join(root, "releases"),
      entry,
      stage: (_folder, _version, signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(new Error("python3 was stopped")));
          Deferred.doneUnsafe(staging, Effect.void);
        }),
      check: async () => {},
    };
    const mockedRegistry = {
      ...registry,
      getProviderMaintenanceCapabilitiesForInstance: () =>
        Effect.succeed({
          ...lifecycleFor(CODEX_DRIVER),
          installedVersion: "0.0.0",
          latestVersion: "0.0.1",
          update: { ...update, allowDuringUse: true, installation },
        }),
    };
    // Built into this scope: the runner listens for the stop signal as long as it lives.
    const runner = Context.get(
      yield* Layer.build(layerTestRunner(mockedRegistry)),
      ProviderMaintenanceRunner.ProviderMaintenanceRunner,
    );
    const check = yield* ProviderMaintenanceRunner.checkInstalledHarnesses(mockedRegistry, runner, {
      enabled: Effect.succeed(true),
      automatic: Effect.succeed(true),
    }).pipe(Effect.forkScoped);
    yield* Deferred.await(staging);
    yield* Effect.sync(() => process.emit("SIGTERM"));
    yield* Fiber.interrupt(check);
    // No record: the next server starts the same update again.
    assert.deepStrictEqual(yield* fs.readDirectory(installation.root), []);
  }).pipe(
    Effect.scoped,
    Effect.provide([
      NodeServices.layer,
      layerNonWindowsPlatform,
      ProviderLatestVersions.layer,
      layerLatestVersionHttpClient("0.0.1"),
      layerMockSpawner(() => {
        throw new Error("unexpected command");
      }),
    ]),
  ),
);

it.effect("an updater that ignores being stopped is ended, so the next update can start", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const started = `${yield* fs.makeTempDirectoryScoped()}/started`;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    yield* spawner.exitCode(ChildProcess.make("mkfifo", [started]));
    const { registry } = yield* makeRegistry(baseNativeCliProvider);
    const updater = yield* makeTestRunner({
      ...registry,
      getProviderMaintenanceCapabilitiesForInstance: (_instanceId, provider) =>
        Effect.succeed(
          makeProviderMaintenanceCapabilities({
            provider,
            packageName: null,
            updateExecutable: "/bin/sh",
            updateArgs: ["-c", `trap '' TERM; echo $$ > '${started}'; while :; do sleep 0.1; done`],
            updateLockKey: "native-agent",
          }),
        ),
    });
    const update = yield* updater
      .updateProvider(NATIVE_CLI_DRIVER)
      .pipe(Effect.forkChild({ startImmediately: true }));
    const pid = Number(yield* fs.readFileString(started));
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        try {
          process.kill(-pid, "SIGKILL");
        } catch {
          // Ended by the runner, as it should be.
        }
      }),
    );
    yield* TestClock.adjust("5 minutes");
    const { providers } = yield* Fiber.join(update);
    assert.strictEqual(providers[0]?.updateState?.status, "failed");
    assert.include(providers[0]?.updateState?.message ?? "", "took too long");
  }).pipe(
    Effect.provide(Layer.mergeAll(NodeServices.layer, layerLatestVersionHttpClient("0.0.0"))),
  ),
);

it.effect("an updater that asks a question ends instead of waiting for an answer", () =>
  Effect.gen(function* () {
    const { registry } = yield* makeRegistry(baseNativeCliProvider);
    const updater = yield* makeTestRunner({
      ...registry,
      getProviderMaintenanceCapabilitiesForInstance: (_instanceId, provider) =>
        Effect.succeed(
          makeProviderMaintenanceCapabilities({
            provider,
            packageName: null,
            updateExecutable: "/bin/sh",
            updateArgs: ["-c", "echo 'Do you want to go on? [y/n]'; read answer || exit 7"],
            updateLockKey: "native-agent",
          }),
        ),
    });
    // The test clock stands still, so a command left waiting would never end.
    const { providers } = yield* updater.updateProvider(NATIVE_CLI_DRIVER);
    assert.strictEqual(providers[0]?.updateState?.status, "failed");
    assert.notInclude(providers[0]?.updateState?.message ?? "", "took too long");
  }).pipe(
    Effect.provide(Layer.mergeAll(NodeServices.layer, layerLatestVersionHttpClient("0.0.0"))),
  ),
);
