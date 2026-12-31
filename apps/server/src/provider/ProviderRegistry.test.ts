import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as CodexInstallation from "./CodexInstallation.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, it, assert, expect } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as CodexErrors from "effect-codex-app-server/errors";
import {
  EnvironmentId,
  ClaudeSettings,
  CodexSettings,
  DEFAULT_SERVER_SETTINGS,
  PROVIDER_WORKSPACE_SNAPSHOT_TTL_MS,
  ProviderDriverKind,
  ProviderInstanceId,
  ServerSettings,
  type ServerProvider,
  type ServerProviderSlashCommand,
  type ServerSettings as ContractServerSettings,
} from "@t3tools/contracts";
import * as PlatformError from "effect/PlatformError";
import { HttpClient, HttpClientResponse } from "effect/http";
import { ChildProcessSpawner } from "effect/process";
import { deepMerge } from "@t3tools/shared/Struct";
import { createModelCapabilities } from "@t3tools/shared/model";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";

import {
  checkCodexProviderStatus,
  makePendingCodexProvider,
  type CodexAppServerProviderSnapshot,
} from "./CodexProvider.ts";
import { checkClaudeProviderStatus } from "./ClaudeProvider.ts";
import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as AntigravityInstallation from "./AntigravityInstallation.ts";
import * as ModelManifest from "./ModelManifest.ts";
import { applyProviderCompatibility } from "./providerCompatibility.ts";
import * as ResetCreditCoordinator from "./resetCreditCoordinator.ts";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as OpenCodeRuntime from "@t3tools/provider-opencode/server/OpenCodeRuntime";
import * as OpenCodeServerLedger from "@t3tools/provider-opencode/server/OpenCodeServerLedger";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as ProviderInstanceRegistryHydration from "./ProviderInstanceRegistryHydration.ts";
import * as ServerConfig from "../config.ts";
import * as ServerSettingsModule from "../serverSettings.ts";
import {
  readProviderStatusCache,
  resolveProviderStatusCachePath,
  writeProviderStatusCache,
} from "./providerStatusCache.ts";
import {
  CLAUDE_BTW_SLASH_COMMAND,
  COMPACT_SLASH_COMMAND,
} from "@t3tools/provider-core/server/snapshotProbe";
import type {
  ProviderInstance,
  ProviderWorkspaceSnapshot,
} from "@t3tools/provider-core/server/driver";
import * as ProviderInstanceRegistry from "./ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";
import { applyHarnessDefaults } from "./harnessDefaults.ts";
import { makeManualOnlyProviderMaintenanceCapabilities } from "@t3tools/provider-core/server/maintenanceResolver";
const decodeServerSettings = Schema.decodeSync(ServerSettings);
const encodeServerSettings = Schema.encodeSync(ServerSettings);
const encodedDefaultServerSettings = encodeServerSettings(DEFAULT_SERVER_SETTINGS);

/** Default slots that settings mark disabled, so their probes never spawn. */
const disabledDefaultSlots = (
  ...drivers: ReadonlyArray<string>
): ContractServerSettings["providerInstances"] =>
  Object.fromEntries(
    drivers.map((driver) => [
      ProviderInstanceId.make(driver),
      { driver: ProviderDriverKind.make(driver), enabled: false },
    ]),
  );

const defaultClaudeSettings: ClaudeSettings = Schema.decodeSync(ClaudeSettings)({});
const defaultCodexSettings: CodexSettings = Schema.decodeSync(CodexSettings)({});
const decodeCodexSettings = Schema.decodeSync(CodexSettings);
const disabledCodexSettings: CodexSettings = Schema.decodeSync(CodexSettings)({
  enabled: false,
});

process.env.T3CODE_CURSOR_ENABLED = "1";

// ── Test helpers ────────────────────────────────────────────────────

const encoder = new TextEncoder();
const TEST_EPOCH = DateTime.makeUnsafe("1970-01-01T00:00:00.000Z");
const withBundledCompatibility = (snapshot: ServerProvider) =>
  applyProviderCompatibility(
    snapshot,
    undefined,
    ModelManifest.BUNDLED_MODEL_MANIFEST.compatibility,
  );

// Provider metadata checks use a bundled manifest and stubbed HTTP.
const layerTestHttpClient = Layer.succeed(
  HttpClient.HttpClient,
  HttpClient.make((request) =>
    Effect.succeed(HttpClientResponse.fromWeb(request, Response.json({ version: "0.0.0" }))),
  ),
).pipe(Layer.provideMerge(ModelManifest.layerTest));

const layerBackgroundPolicyAlwaysRun = Layer.mock(BackgroundPolicy.BackgroundPolicy)({
  reportClientActivity: () => Effect.void,
  removeRpcClient: () => Effect.void,
  reportHostPowerState: () => Effect.void,
  snapshot: Effect.succeed({
    hostPower: {
      source: "unknown",
      idle: "unknown",
      idleSeconds: null,
      locked: "unknown",
      suspended: false,
      onBattery: "unknown",
      lowPowerMode: "unknown",
      thermalState: "unknown",
      stale: true,
      updatedAt: TEST_EPOCH,
    },
    leases: [],
    activeForegroundLeaseCount: 0,
    activeScopeKeys: [],
    shouldRunOpportunisticWork: true,
    updatedAt: TEST_EPOCH,
  }),
  streamChanges: Stream.empty,
  hasDemand: () => Effect.succeed(true),
  shouldRunScopeWork: () => Effect.succeed(true),
  shouldRunOpportunisticWork: Effect.succeed(true),
});

function selectDescriptor(
  id: string,
  label: string,
  options: ReadonlyArray<{ id: string; label: string; isDefault?: boolean }>,
) {
  return {
    id,
    label,
    type: "select" as const,
    options: [...options],
    ...(options.find((option) => option.isDefault)?.id
      ? { currentValue: options.find((option) => option.isDefault)?.id }
      : {}),
  };
}

function booleanDescriptor(id: string, label: string) {
  return {
    id,
    label,
    type: "boolean" as const,
  };
}

type TestClaudeCapabilities = {
  readonly email: string | undefined;
  readonly subscriptionType: string | undefined;
  readonly tokenSource: string | undefined;
  readonly apiKeySource: string | undefined;
  readonly apiProvider: string | undefined;
  readonly slashCommands: ReadonlyArray<ServerProviderSlashCommand>;
};

function claudeCapabilities(overrides: Partial<TestClaudeCapabilities> = {}) {
  return () =>
    Effect.succeed({
      email: undefined,
      subscriptionType: undefined,
      tokenSource: undefined,
      apiKeySource: undefined,
      apiProvider: undefined,
      slashCommands: [],
      ...overrides,
    });
}

const noClaudeCapabilities = () =>
  Effect.sync(() => undefined as TestClaudeCapabilities | undefined);

function mockHandle(result: { stdout: string; stderr: string; code: number }) {
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1),
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(result.code)),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: Stream.make(encoder.encode(result.stdout)),
    stderr: Stream.make(encoder.encode(result.stderr)),
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });
}

function layerMockSpawner(
  handler: (args: ReadonlyArray<string>) => {
    stdout: string;
    stderr: string;
    code: number;
  },
) {
  return Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make((command) => {
      const cmd = command as unknown as { args: ReadonlyArray<string> };
      return Effect.succeed(mockHandle(handler(cmd.args)));
    }),
  );
}

function recordingMockSpawnerLayer(
  handler: (args: ReadonlyArray<string>) => {
    stdout: string;
    stderr: string;
    code: number;
  },
) {
  const commands: Array<{
    readonly args: ReadonlyArray<string>;
    readonly env: NodeJS.ProcessEnv | undefined;
  }> = [];
  const layer = Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make((command) => {
      const cmd = command as unknown as {
        args: ReadonlyArray<string>;
        options?: {
          readonly env?: NodeJS.ProcessEnv;
        };
      };
      commands.push({ args: cmd.args, env: cmd.options?.env });
      return Effect.succeed(mockHandle(handler(cmd.args)));
    }),
  );
  return { layer, commands };
}

function layerMockCommandSpawner(
  handler: (
    command: string,
    args: ReadonlyArray<string>,
  ) => { stdout: string; stderr: string; code: number },
) {
  return Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make((command) => {
      const cmd = command as unknown as {
        command: string;
        args: ReadonlyArray<string>;
      };
      return Effect.succeed(mockHandle(handler(cmd.command, cmd.args)));
    }),
  );
}

function layerFailingSpawner(description: string) {
  return Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make(() =>
      Effect.fail(
        PlatformError.systemError({
          _tag: "NotFound",
          module: "ChildProcess",
          method: "spawn",
          description,
        }),
      ),
    ),
  );
}

function layerHangingScopedSpawner(killCalls: Ref.Ref<number>, started?: Deferred.Deferred<void>) {
  return Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make(() =>
      Effect.gen(function* () {
        if (started) yield* Deferred.succeed(started, undefined);
        const handle = ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(1),
          exitCode: Effect.never,
          isRunning: Effect.succeed(true),
          kill: () => Ref.update(killCalls, (current) => current + 1),
          unref: Effect.succeed(Effect.void),
          stdin: Sink.drain,
          stdout: Stream.never,
          stderr: Stream.never,
          all: Stream.never,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
        });
        yield* Effect.addFinalizer(() => handle.kill().pipe(Effect.ignore));
        return handle;
      }),
    ),
  );
}

const codexModelCapabilities = createModelCapabilities({
  optionDescriptors: [
    selectDescriptor("reasoningEffort", "Reasoning", [
      { id: "high", label: "High", isDefault: true },
      { id: "low", label: "Low" },
    ]),
    booleanDescriptor("fastMode", "Fast Mode"),
  ],
}) satisfies NonNullable<ServerProvider["models"][number]["capabilities"]>;

function makeCodexProbeSnapshot(
  input: Partial<CodexAppServerProviderSnapshot> = {},
): CodexAppServerProviderSnapshot {
  return {
    version: "1.0.0",
    account: {
      account: {
        type: "chatgpt",
        email: "test@example.com",
        planType: "pro",
      },
      requiresOpenaiAuth: false,
    },
    models: [
      {
        slug: "gpt-live-codex",
        name: "GPT Live Codex",
        isCustom: false,
        capabilities: codexModelCapabilities,
      },
    ],
    skills: [],
    ...input,
  };
}

function makeMutableServerSettingsService(
  initial: ContractServerSettings = DEFAULT_SERVER_SETTINGS,
) {
  return Effect.gen(function* () {
    const settingsRef = yield* Ref.make(initial);
    const changes = yield* PubSub.unbounded<ContractServerSettings>();

    return {
      start: Effect.void,
      ready: Effect.void,
      getSettings: Ref.get(settingsRef),
      getProviderPolicy: Ref.get(settingsRef),
      updateSettings: (patch) =>
        Effect.gen(function* () {
          const current = yield* Ref.get(settingsRef);
          const next = applyServerSettingsPatch(current, patch);
          encodeServerSettings(next);
          yield* Ref.set(settingsRef, next);
          yield* PubSub.publish(changes, next);
          return next;
        }),
      modifySettings: (update) =>
        Ref.get(settingsRef).pipe(
          Effect.flatMap(update),
          Effect.flatMap((patch) =>
            Effect.gen(function* () {
              const next = applyServerSettingsPatch(yield* Ref.get(settingsRef), patch);
              yield* Ref.set(settingsRef, next);
              yield* PubSub.publish(changes, next);
              return next;
            }),
          ),
        ),
      updateProviderInstance: (mutation, patch = {}) =>
        Effect.gen(function* () {
          const current = yield* Ref.get(settingsRef);
          const next = ServerSettingsModule.applyProviderInstanceMutation(
            applyServerSettingsPatch(current, patch),
            mutation,
          );
          encodeServerSettings(next);
          yield* Ref.set(settingsRef, next);
          yield* PubSub.publish(changes, next);
          return next;
        }),
      withSettingsSnapshot: (use) => Ref.get(settingsRef).pipe(Effect.flatMap(use)),
      get streamChanges() {
        return Stream.fromPubSub(changes);
      },
      get subscribeChanges() {
        return PubSub.subscribe(changes).pipe(
          Effect.map((subscription) => Stream.fromSubscription(subscription)),
        );
      },
    } satisfies ServerSettingsModule.ServerSettingsService["Service"];
  });
}

// The registry writes the status cache and only then publishes the change, so
// a subscriber that sees `checkedAt` on the stream knows the file is on disk.
// Subscribed before the publish that triggers it; a spin on the file would
// race the write and lose on a slow host.
const awaitPersistedProvider = (
  registry: ProviderRegistry.ProviderRegistry["Service"],
  checkedAt: string,
) =>
  registry.streamChanges.pipe(
    Stream.filter((providers) => providers.some((provider) => provider.checkedAt === checkedAt)),
    Stream.take(1),
    Stream.runDrain,
    Effect.forkScoped,
  );

const layerTestNodeServices = Layer.mergeAll(
  NodeServices.layer,
  Layer.mock(CodexInstallation.CodexInstallation)({
    managedDirectory: "unused-managed-installation",
  }),
  Layer.mock(ServerSecretStore.ServerSecretStore)({}),
  Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
    getEnvironmentId: Effect.succeed(EnvironmentId.make("00000000-0000-4000-8000-000000000001")),
  }),
);

it.layer(
  Layer.mergeAll(layerTestNodeServices, ServerSettingsModule.layerTest(), layerTestHttpClient),
)("ProviderRegistry", (it) => {
  describe("checkCodexProviderStatus", () => {
    it.effect("uses the app-server account and model list for provider status", () =>
      Effect.gen(function* () {
        const status = yield* checkCodexProviderStatus(defaultCodexSettings, () =>
          Effect.succeed(
            makeCodexProbeSnapshot({
              skills: [
                {
                  name: "github:gh-fix-ci",
                  path: "/Users/test/.codex/skills/gh-fix-ci/SKILL.md",
                  enabled: true,
                  displayName: "CI Debug",
                  shortDescription: "Debug failing GitHub Actions checks",
                },
              ],
            }),
          ),
        );
        assert.strictEqual(status.status, "ready");
        assert.strictEqual(status.installed, true);
        assert.strictEqual(status.version, "1.0.0");
        assert.strictEqual(status.auth.status, "authenticated");
        assert.strictEqual(status.auth.type, "chatgpt");
        assert.strictEqual(status.auth.label, "ChatGPT Pro 20x Subscription");
        assert.strictEqual(status.auth.email, "test@example.com");
        assert.deepStrictEqual(status.models, [
          {
            slug: "gpt-live-codex",
            name: "GPT Live Codex",
            isCustom: false,
            capabilities: codexModelCapabilities,
          },
        ]);
        assert.deepStrictEqual(status.skills, [
          {
            name: "github:gh-fix-ci",
            path: "/Users/test/.codex/skills/gh-fix-ci/SKILL.md",
            enabled: true,
            displayName: "CI Debug",
            shortDescription: "Debug failing GitHub Actions checks",
          },
        ]);
        assert.deepStrictEqual(status.slashCommands.slice(1), [
          {
            name: "side",
            description: "Start a side conversation in an ephemeral fork",
            input: { hint: "[question]" },
          },
          {
            name: "goal",
            description: "Set a goal Codex keeps working toward until it is done",
            input: { hint: "Objective, or pause, resume, clear" },
          },
          {
            name: "feedback",
            description: "Send this thread and Codex logs to OpenAI",
            input: { hint: "Describe the issue (optional)" },
          },
        ]);
      }),
    );

    it.effect("passes configured launch args to the Codex provider probe", () =>
      Effect.gen(function* () {
        let observedLaunchArgs: string | undefined;
        const settings = decodeCodexSettings({ launchArgs: "--strict-config --enable foo" });

        const status = yield* checkCodexProviderStatus(settings, (input) => {
          observedLaunchArgs = input.launchArgs;
          return Effect.succeed(makeCodexProbeSnapshot());
        });

        assert.strictEqual(status.status, "ready");
        assert.strictEqual(observedLaunchArgs, "--strict-config --enable foo");
      }),
    );

    it.effect("returns unauthenticated when app-server requires OpenAI auth", () =>
      Effect.gen(function* () {
        const status = yield* checkCodexProviderStatus(defaultCodexSettings, () =>
          Effect.succeed(
            makeCodexProbeSnapshot({
              account: {
                account: null,
                requiresOpenaiAuth: true,
              },
            }),
          ),
        );

        assert.strictEqual(status.status, "error");
        assert.strictEqual(status.auth.status, "unauthenticated");
        assert.strictEqual(
          status.message,
          "Codex is signed out. In a terminal on this computer, run `codex login`, then refresh.",
        );
      }),
    );

    it.effect("names the folder of a second signed-out Codex account in its sign-in command", () =>
      Effect.gen(function* () {
        const status = yield* checkCodexProviderStatus(
          { ...defaultCodexSettings, homePath: "/home/me/.codex work" },
          () =>
            Effect.succeed(
              makeCodexProbeSnapshot({ account: { account: null, requiresOpenaiAuth: true } }),
            ),
        ).pipe(Effect.provideService(HostProcess.Platform, "linux"));

        assert.strictEqual(
          status.message,
          "Codex is signed out. In a terminal on this computer, run `CODEX_HOME='/home/me/.codex work' codex login`, then refresh.",
        );
      }),
    );

    it.effect("returns ready with unknown auth when app-server does not require OpenAI auth", () =>
      Effect.gen(function* () {
        const status = yield* checkCodexProviderStatus(defaultCodexSettings, () =>
          Effect.succeed(
            makeCodexProbeSnapshot({
              account: {
                account: null,
                requiresOpenaiAuth: false,
              },
            }),
          ),
        );

        assert.strictEqual(status.status, "ready");
        assert.strictEqual(status.auth.status, "unknown");
      }),
    );

    it.effect("returns an api key label for codex api key auth", () =>
      Effect.gen(function* () {
        const status = yield* checkCodexProviderStatus(defaultCodexSettings, () =>
          Effect.succeed(
            makeCodexProbeSnapshot({
              account: {
                account: { type: "apiKey" },
                requiresOpenaiAuth: false,
              },
            }),
          ),
        );

        assert.strictEqual(status.status, "ready");
        assert.strictEqual(status.auth.status, "authenticated");
        assert.strictEqual(status.auth.type, "apiKey");
        assert.strictEqual(status.auth.label, "OpenAI API Key");
      }),
    );

    it.effect("returns an Amazon Bedrock label for codex Bedrock auth", () =>
      Effect.gen(function* () {
        const status = yield* checkCodexProviderStatus(defaultCodexSettings, () =>
          Effect.succeed(
            makeCodexProbeSnapshot({
              account: {
                account: { type: "amazonBedrock" },
                requiresOpenaiAuth: false,
              },
            }),
          ),
        );

        assert.strictEqual(status.status, "ready");
        assert.strictEqual(status.auth.status, "authenticated");
        assert.strictEqual(status.auth.type, "amazonBedrock");
        assert.strictEqual(status.auth.label, "Amazon Bedrock");
      }),
    );

    it.effect("keeps the built-in commands until the first Codex probe finishes", () =>
      Effect.gen(function* () {
        const status = yield* makePendingCodexProvider(defaultCodexSettings);
        assert.deepStrictEqual(
          status.slashCommands.map(({ name }) => name),
          ["compact", "side", "goal", "feedback"],
        );
        const disabled = yield* makePendingCodexProvider(disabledCodexSettings);
        assert.deepStrictEqual(disabled.slashCommands, []);
      }),
    );

    it.effect.each([
      "codex",
      "/Applications/Custom App.app/Contents/Resources/codex",
      "C:\\Tools\\codex.exe",
    ])("explains how to configure a Codex executable that cannot start: %s", (binaryPath) =>
      Effect.gen(function* () {
        const settings = { ...defaultCodexSettings, binaryPath };
        const status = yield* checkCodexProviderStatus(settings, (input) => {
          assert.strictEqual(input.binaryPath, binaryPath);
          return Effect.fail(
            new CodexErrors.CodexAppServerSpawnError({
              command: `${binaryPath} app-server`,
              cause: new Error("spawn ENOENT"),
            }),
          );
        });
        assert.strictEqual(status.status, "error");
        assert.strictEqual(status.installed, false);
        assert.strictEqual(status.auth.status, "unknown");
        assert.deepStrictEqual(
          status.slashCommands.map(({ name }) => name),
          ["compact", "side", "goal", "feedback"],
        );
        assert.include(status.message, binaryPath);
        assert.include(status.message, "Settings › Providers › Codex › Binary path");
        assert.strictEqual(
          status.message?.includes("the ChatGPT app alone is not enough"),
          binaryPath === "codex",
        );
        // The button is in that dialog. The Codex page itself has none.
        assert.strictEqual(
          status.message?.includes(
            "Choose Continue with ChatGPT in Settings › Providers › Add provider",
          ),
          binaryPath === "codex",
        );
        assert.strictEqual(settings.binaryPath, binaryPath);
      }),
    );

    it.effect(
      "does not time out a healthy probe slower than the shared 10s auth-probe timeout (#7513)",
      () =>
        Effect.gen(function* () {
          const statusFiber = yield* checkCodexProviderStatus(defaultCodexSettings, () =>
            Effect.sleep("15 seconds").pipe(Effect.as(makeCodexProbeSnapshot())),
          ).pipe(Effect.forkChild);

          yield* Effect.yieldNow;
          yield* TestClock.adjust("15 seconds");

          const status = yield* Fiber.join(statusFiber);
          assert.strictEqual(status.status, "ready");
        }),
    );

    it.effect("closes the app-server probe scope when provider status times out", () =>
      Effect.gen(function* () {
        const killCalls = yield* Ref.make(0);
        const statusFiber = yield* checkCodexProviderStatus(defaultCodexSettings).pipe(
          Effect.provide(layerHangingScopedSpawner(killCalls)),
          Effect.forkChild,
        );

        yield* Effect.yieldNow;
        yield* TestClock.adjust("21 seconds");
        yield* Effect.yieldNow;

        const status = yield* Fiber.join(statusFiber);
        assert.strictEqual(status.status, "error");
        assert.deepStrictEqual(
          status.slashCommands.map(({ name }) => name),
          ["compact", "side", "goal", "feedback"],
        );
        assert.strictEqual(status.refreshing, true);
        assert.strictEqual(
          status.message,
          "Codex took too long to answer. SSHCode checks it again by itself.",
        );
        assert.strictEqual(yield* Ref.get(killCalls), 1);
      }),
    );
  });

  describe("ProviderRegistry.layer", () => {
    it("stores workspace skills and commands without changing machine metadata", () => {
      const provider = {
        instanceId: ProviderInstanceId.make("codex"),
        driver: ProviderDriverKind.make("codex"),
        status: "ready",
        enabled: true,
        installed: true,
        auth: { status: "authenticated" },
        checkedAt: "2026-03-25T00:00:00.000Z",
        version: "1.0.0",
        models: [],
        slashCommands: [{ name: "global" }],
        skills: [{ name: "global", path: "/global/SKILL.md", enabled: true }],
      } satisfies ServerProvider;
      const scopedSnapshot = {
        ...provider,
        checkedAt: "2026-03-25T00:01:00.000Z",
        slashCommands: [{ name: "project" }],
        skills: [{ name: "project", path: "/project/SKILL.md", enabled: true }],
      } satisfies ServerProvider;

      const result = ProviderRegistry.upsertProviderWorkspaceSnapshot(
        provider,
        "/project",
        scopedSnapshot,
      );

      assert.deepStrictEqual(result.slashCommands, provider.slashCommands);
      assert.deepStrictEqual(result.skills, provider.skills);
      assert.deepStrictEqual(result.workspaceSnapshots, [
        {
          cwd: "/project",
          checkedAt: scopedSnapshot.checkedAt,
          slashCommands: scopedSnapshot.slashCommands,
          skills: scopedSnapshot.skills,
        },
      ]);

      const pendingSnapshot = {
        ...scopedSnapshot,
        slashCommands: [COMPACT_SLASH_COMMAND],
        slashCommandsPending: true,
      } satisfies ProviderWorkspaceSnapshot;
      const partial = ProviderRegistry.upsertProviderWorkspaceSnapshot(
        result,
        "/project",
        pendingSnapshot,
      );
      assert.deepStrictEqual(partial.workspaceSnapshots?.[0]?.slashCommands, [{ name: "project" }]);
      assert.strictEqual(partial.workspaceSnapshots?.[0]?.slashCommandsPending, true);
      const otherProject = ProviderRegistry.upsertProviderWorkspaceSnapshot(
        partial,
        "/other-project",
        pendingSnapshot,
      );
      assert.deepStrictEqual(otherProject.workspaceSnapshots?.[1]?.slashCommands, [
        COMPACT_SLASH_COMMAND,
      ]);
      const recovered = ProviderRegistry.upsertProviderWorkspaceSnapshot(partial, "/project", {
        ...scopedSnapshot,
        slashCommands: [COMPACT_SLASH_COMMAND, { name: "replacement" }],
      });
      assert.deepStrictEqual(recovered.workspaceSnapshots?.[0]?.slashCommands, [
        COMPACT_SLASH_COMMAND,
        { name: "replacement" },
      ]);
      assert.strictEqual(recovered.workspaceSnapshots?.[0]?.slashCommandsPending, undefined);
    });

    it("preserves previously discovered provider models when a refresh returns none", () => {
      const previousProvider = {
        instanceId: ProviderInstanceId.make("cursor"),
        driver: ProviderDriverKind.make("cursor"),
        status: "ready",
        enabled: true,
        installed: true,
        auth: { status: "authenticated" },
        checkedAt: "2026-04-14T00:00:00.000Z",
        version: "2026.04.09-f2b0fcd",
        models: [
          {
            slug: "claude-opus-4-6",
            name: "Opus 4.6",
            isCustom: false,
            capabilities: createModelCapabilities({
              optionDescriptors: [
                selectDescriptor("reasoning", "Reasoning", [
                  { id: "high", label: "High", isDefault: true },
                ]),
                booleanDescriptor("fastMode", "Fast Mode"),
                booleanDescriptor("thinking", "Thinking"),
              ],
            }),
          },
        ],
        slashCommands: [{ name: "review", description: "Review changes" }],
        skills: [
          {
            name: "typescript",
            description: "TypeScript help",
            path: "/skills/typescript/SKILL.md",
            enabled: true,
          },
        ],
      } as const satisfies ServerProvider;
      const refreshedProvider = {
        ...previousProvider,
        checkedAt: "2026-04-14T00:01:00.000Z",
        models: [],
        slashCommands: [],
        skills: [],
      } satisfies ServerProvider;

      assert.deepStrictEqual(
        ProviderRegistry.mergeProviderSnapshot(previousProvider, refreshedProvider).models,
        [...previousProvider.models],
      );
      assert.deepStrictEqual(
        ProviderRegistry.mergeProviderSnapshot(previousProvider, refreshedProvider).slashCommands,
        [],
      );
      assert.deepStrictEqual(
        ProviderRegistry.mergeProviderSnapshot(previousProvider, refreshedProvider).skills,
        [],
      );
    });

    it("drops custom models the refreshed snapshot no longer carries", () => {
      const previousProvider = {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        driver: ProviderDriverKind.make("claudeAgent"),
        status: "ready",
        enabled: true,
        installed: true,
        auth: { status: "authenticated" },
        checkedAt: "2026-04-14T00:00:00.000Z",
        version: "2.1.0",
        models: [
          {
            slug: "claude-sonnet-4-6",
            name: "Sonnet 4.6",
            isCustom: false,
            capabilities: null,
          },
          {
            slug: "removed-custom",
            name: "removed-custom",
            isCustom: true,
            capabilities: null,
          },
        ],
        slashCommands: [],
        skills: [],
      } as const satisfies ServerProvider;
      const refreshedProvider = {
        ...previousProvider,
        checkedAt: "2026-04-14T00:01:00.000Z",
        models: [previousProvider.models[0]],
      } satisfies ServerProvider;

      assert.deepStrictEqual(
        ProviderRegistry.mergeProviderSnapshot(previousProvider, refreshedProvider).models,
        [...refreshedProvider.models],
      );
    });

    it("does not bring back models the installed CLI is too old to run", () => {
      // The pending snapshot lists the whole catalog before the version is known.
      const pendingProvider = {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        driver: ProviderDriverKind.make("claudeAgent"),
        status: "warning",
        enabled: true,
        installed: false,
        auth: { status: "unknown" },
        checkedAt: "2026-04-14T00:00:00.000Z",
        version: null,
        models: [
          { slug: "claude-old", name: "Old", isCustom: false, capabilities: null },
          { slug: "claude-next", name: "Next", isCustom: false, capabilities: null },
        ],
        slashCommands: [],
        skills: [],
      } as const satisfies ServerProvider;
      const probedProvider = {
        ...pendingProvider,
        status: "ready",
        installed: true,
        auth: { status: "authenticated" },
        version: "1.0.0",
        models: [pendingProvider.models[0]],
        updateRequiredModels: [{ slug: "claude-next", name: "Next", minVersion: "1.1.0" }],
      } satisfies ServerProvider;

      assert.deepStrictEqual(
        ProviderRegistry.mergeProviderSnapshot(pendingProvider, probedProvider).models,
        [...probedProvider.models],
      );
    });

    it("drops stale ACP Registry models missing from a completed discovery probe", () => {
      const previousProvider = {
        instanceId: ProviderInstanceId.make("acpRegistry_codex"),
        driver: ProviderDriverKind.make("acpRegistry"),
        status: "ready",
        enabled: true,
        installed: true,
        auth: { status: "authenticated" },
        checkedAt: "2026-08-13T00:00:00.000Z",
        version: "1.2.0",
        models: [
          { slug: "gpt-5.6-sol", name: "GPT-5.6-Sol", isCustom: false, capabilities: null },
          {
            slug: "gpt-5.6-sol[low]",
            name: "GPT-5.6-Sol (low)",
            isCustom: false,
            capabilities: null,
          },
          { slug: "default", name: "Default", isCustom: false, capabilities: null },
        ],
        nativeSessions: { canList: false, canLoad: false, canResume: false },
        slashCommands: [],
        skills: [],
      } as const satisfies ServerProvider;
      const refreshedProvider = {
        ...previousProvider,
        checkedAt: "2026-08-13T00:01:00.000Z",
        models: [{ slug: "gpt-5.6-sol", name: "GPT-5.6-Sol", isCustom: false, capabilities: null }],
      } satisfies ServerProvider;

      assert.deepStrictEqual(
        ProviderRegistry.mergeProviderSnapshot(previousProvider, refreshedProvider).models,
        [...refreshedProvider.models],
      );
    });

    it("drops stale ACP Registry models when an agent without sign-in completes discovery", () => {
      const previousProvider = {
        instanceId: ProviderInstanceId.make("acpRegistry_kimi"),
        driver: ProviderDriverKind.make("acpRegistry"),
        status: "ready",
        enabled: true,
        installed: true,
        auth: { status: "unknown", canLogout: false },
        checkedAt: "2026-08-13T00:00:00.000Z",
        version: "1.2.0",
        models: [
          { slug: "kimi-old", name: "Kimi Old", isCustom: false, capabilities: null },
          { slug: "default", name: "Default", isCustom: false, capabilities: null },
        ],
        nativeSessions: { canList: true, canLoad: true, canResume: false },
        slashCommands: [],
        skills: [],
      } as const satisfies ServerProvider;
      // Agents that advertise no auth methods stay "unknown" after every probe.
      const probedProvider = {
        ...previousProvider,
        checkedAt: "2026-08-13T00:01:00.000Z",
        models: [{ slug: "kimi-new", name: "Kimi New", isCustom: false, capabilities: null }],
      } satisfies ServerProvider;

      assert.deepStrictEqual(
        ProviderRegistry.mergeProviderSnapshot(previousProvider, probedProvider).models,
        [...probedProvider.models],
      );
    });

    it("retains ACP Registry models while discovery has not completed", () => {
      const previousProvider = {
        instanceId: ProviderInstanceId.make("acpRegistry_codex"),
        driver: ProviderDriverKind.make("acpRegistry"),
        status: "ready",
        enabled: true,
        installed: true,
        auth: { status: "authenticated" },
        checkedAt: "2026-08-13T00:00:00.000Z",
        version: "1.2.0",
        models: [{ slug: "gpt-5.6-sol", name: "GPT-5.6-Sol", isCustom: false, capabilities: null }],
        slashCommands: [],
        skills: [],
      } as const satisfies ServerProvider;
      const checkingProvider = {
        ...previousProvider,
        checkedAt: "2026-08-13T00:01:00.000Z",
        auth: { status: "unknown" },
        message: "Checking ACP authentication, models, and commands in the background...",
        models: [{ slug: "default", name: "Default", isCustom: false, capabilities: null }],
      } satisfies ServerProvider;
      // A saved sign-in confirmation marks the readiness snapshot authenticated
      // before discovery has run.
      const confirmedCheckingProvider = {
        ...checkingProvider,
        auth: { status: "authenticated" },
      } satisfies ServerProvider;
      const failedProbeProvider = {
        ...checkingProvider,
        status: "warning",
        message: "ACP discovery failed.",
      } satisfies ServerProvider;

      assert.deepStrictEqual(
        ProviderRegistry.mergeProviderSnapshot(previousProvider, checkingProvider).models,
        [
          { slug: "default", name: "Default", isCustom: false, capabilities: null },
          { slug: "gpt-5.6-sol", name: "GPT-5.6-Sol", isCustom: false, capabilities: null },
        ],
      );
      assert.deepStrictEqual(
        ProviderRegistry.mergeProviderSnapshot(previousProvider, confirmedCheckingProvider).models,
        [
          { slug: "default", name: "Default", isCustom: false, capabilities: null },
          { slug: "gpt-5.6-sol", name: "GPT-5.6-Sol", isCustom: false, capabilities: null },
        ],
      );
      assert.deepStrictEqual(
        ProviderRegistry.mergeProviderSnapshot(previousProvider, failedProbeProvider).models,
        [
          { slug: "default", name: "Default", isCustom: false, capabilities: null },
          { slug: "gpt-5.6-sol", name: "GPT-5.6-Sol", isCustom: false, capabilities: null },
        ],
      );
    });

    it("drops stale OpenCode models missing from a successful refresh", () => {
      const previousProvider = {
        instanceId: ProviderInstanceId.make("opencode"),
        driver: ProviderDriverKind.make("opencode"),
        status: "ready",
        enabled: true,
        installed: true,
        auth: { status: "authenticated" },
        checkedAt: "2026-07-17T00:00:00.000Z",
        version: "1.0.0",
        models: [
          {
            slug: "github/gpt-5",
            name: "GPT-5",
            subProvider: "GitHub",
            isCustom: false,
            capabilities: null,
          },
          {
            slug: "removed-plugin/model",
            name: "Removed Plugin Model",
            subProvider: "Removed Plugin",
            isCustom: false,
            capabilities: null,
          },
        ],
        slashCommands: [],
        skills: [],
      } as const satisfies ServerProvider;
      const refreshedProvider = {
        ...previousProvider,
        checkedAt: "2026-07-17T00:01:00.000Z",
        models: [
          {
            slug: "github/gpt-5",
            name: "GPT-5",
            subProvider: "GitHub",
            isCustom: false,
            capabilities: null,
          },
        ],
      } satisfies ServerProvider;

      assert.deepStrictEqual(
        ProviderRegistry.mergeProviderSnapshot(previousProvider, refreshedProvider).models,
        [...refreshedProvider.models],
      );
    });

    it.each(["muse", "cursor", "grok"])(
      "drops %s models a successful discovery no longer lists",
      (driver) => {
        const model = (slug: string) => ({ slug, name: slug, isCustom: false, capabilities: null });
        const previousProvider = {
          instanceId: ProviderInstanceId.make(driver),
          driver: ProviderDriverKind.make(driver),
          status: "ready",
          enabled: true,
          installed: true,
          auth: { status: "unknown" },
          checkedAt: "2026-11-15T00:00:00.000Z",
          version: "1.4.20",
          // A row an earlier sign-in listed, kept alive through the status cache.
          models: [model("current"), model("retired-contributor")],
          slashCommands: [],
          skills: [],
        } as const satisfies ServerProvider;
        const refreshed = {
          ...previousProvider,
          checkedAt: "2026-11-15T00:01:00.000Z",
          models: [model("current")],
        } satisfies ServerProvider;
        assert.deepStrictEqual(
          ProviderRegistry.mergeProviderSnapshot(previousProvider, refreshed).models,
          [model("current")],
        );
        // A failed check still keeps the last known inventory.
        const failed = {
          ...previousProvider,
          status: "error",
          checkedAt: "2026-11-15T00:02:00.000Z",
          models: [],
        } satisfies ServerProvider;
        assert.deepStrictEqual(
          ProviderRegistry.mergeProviderSnapshot(previousProvider, failed).models,
          [...previousProvider.models],
        );
      },
    );

    it("keeps Grok ready with its last options when ACP discovery is incomplete", () => {
      const saved: ServerProvider = {
        instanceId: ProviderInstanceId.make("grok"),
        driver: ProviderDriverKind.make("grok"),
        enabled: true,
        installed: true,
        status: "ready",
        auth: { status: "authenticated" },
        version: "1.4.20",
        models: [
          { slug: "grok", name: "Grok", isCustom: false, capabilities: codexModelCapabilities },
        ],
        checkedAt: "2026-11-15T00:00:00.000Z",
        slashCommands: [],
        skills: [],
      };
      const partial: ServerProvider = {
        ...saved,
        status: "warning",
        refreshing: true,
        models: [{ ...saved.models[0]!, capabilities: null }],
      };
      const retained = ProviderRegistry.mergeProviderSnapshot(saved, partial);
      expect(retained).toMatchObject({ status: "ready", refreshing: true, models: saved.models });
      expect(
        ProviderRegistry.mergeProviderSnapshot(retained, {
          ...saved,
          status: "error",
          auth: { status: "unauthenticated" },
          models: [],
        }),
      ).toMatchObject({ status: "error", auth: { status: "unauthenticated" }, models: [] });
    });

    it("drops Muse models when its sign-in lists none", () => {
      const previousProvider = {
        instanceId: ProviderInstanceId.make("muse"),
        driver: ProviderDriverKind.make("muse"),
        status: "ready",
        enabled: true,
        installed: true,
        auth: { status: "unknown" },
        checkedAt: "2026-11-15T00:00:00.000Z",
        version: "1.4.20",
        models: [{ slug: "retired", name: "Retired", isCustom: false, capabilities: null }],
        slashCommands: [],
        skills: [],
      } as const satisfies ServerProvider;
      const signedOut = {
        ...previousProvider,
        status: "warning",
        auth: { status: "unauthenticated" },
        checkedAt: "2026-11-15T00:01:00.000Z",
        models: [],
      } satisfies ServerProvider;
      assert.deepStrictEqual(
        ProviderRegistry.mergeProviderSnapshot(previousProvider, signedOut).models,
        [],
      );
    });

    it("retains stale OpenCode models when a refresh fails or lists none", () => {
      const previousProvider = {
        instanceId: ProviderInstanceId.make("opencode"),
        driver: ProviderDriverKind.make("opencode"),
        status: "ready",
        enabled: true,
        installed: true,
        auth: { status: "authenticated" },
        checkedAt: "2026-07-17T00:00:00.000Z",
        version: "1.0.0",
        models: [
          {
            slug: "github/gpt-5",
            name: "GPT-5",
            subProvider: "GitHub",
            isCustom: false,
            capabilities: null,
          },
        ],
        slashCommands: [{ name: "review", description: "Review changes" }],
        skills: [
          {
            name: "typescript",
            description: "TypeScript help",
            path: "/skills/typescript/SKILL.md",
            enabled: true,
          },
        ],
      } as const satisfies ServerProvider;
      const refreshedProvider = {
        ...previousProvider,
        status: "error",
        auth: { status: "unknown" },
        checkedAt: "2026-07-17T00:01:00.000Z",
        models: [],
        message: "Failed to refresh OpenCode models.",
      } satisfies ServerProvider;

      assert.deepStrictEqual(
        ProviderRegistry.mergeProviderSnapshot(previousProvider, refreshedProvider).models,
        [...previousProvider.models],
      );
      assert.deepStrictEqual(
        ProviderRegistry.mergeProviderSnapshot(previousProvider, refreshedProvider).slashCommands,
        previousProvider.slashCommands,
      );
      assert.deepStrictEqual(
        ProviderRegistry.mergeProviderSnapshot(previousProvider, refreshedProvider).skills,
        previousProvider.skills,
      );

      const emptyCatalogProvider = {
        ...refreshedProvider,
        version: "2.2.5",
        status: "warning",
        auth: { status: "unknown" },
        message: "OpenCode 2 is running, but it did not list any models yet.",
        slashCommands: [],
        skills: [],
      } satisfies ServerProvider;
      const mergedEmptyCatalog = ProviderRegistry.mergeProviderSnapshot(
        previousProvider,
        emptyCatalogProvider,
      );
      assert.deepStrictEqual(mergedEmptyCatalog.models, [...previousProvider.models]);
      assert.deepStrictEqual(mergedEmptyCatalog.slashCommands, previousProvider.slashCommands);
      assert.deepStrictEqual(mergedEmptyCatalog.skills, previousProvider.skills);
    });

    it("classifies pending, logout, uninstall, and reconnect OpenCode inventories", () => {
      const previousProvider = {
        instanceId: ProviderInstanceId.make("opencode"),
        driver: ProviderDriverKind.make("opencode"),
        status: "ready",
        enabled: true,
        installed: true,
        auth: { status: "authenticated" },
        checkedAt: "2026-07-17T00:00:00.000Z",
        version: "1.0.0",
        models: [
          {
            slug: "github/gpt-5",
            name: "GPT-5",
            subProvider: "GitHub",
            isCustom: false,
            capabilities: null,
          },
          {
            slug: "removed-plugin/model",
            name: "Removed Plugin Model",
            subProvider: "Removed Plugin",
            isCustom: false,
            capabilities: null,
          },
        ],
        slashCommands: [{ name: "review", description: "Review changes" }],
        skills: [
          {
            name: "typescript",
            description: "TypeScript help",
            path: "/skills/typescript/SKILL.md",
            enabled: true,
          },
        ],
      } as const satisfies ServerProvider;
      const pendingProvider = {
        ...previousProvider,
        status: "warning",
        installed: false,
        auth: { status: "unknown" },
        checkedAt: "2026-07-17T00:01:00.000Z",
        version: null,
        models: [],
        message: "OpenCode has not been checked yet.",
      } satisfies ServerProvider;
      const loggedOutProvider = {
        ...previousProvider,
        status: "warning",
        auth: { status: "unknown" },
        checkedAt: "2026-07-17T00:02:00.000Z",
        models: [],
        slashCommands: [],
        skills: [],
        message: "OpenCode is available, but it did not report any connected upstream providers.",
      } satisfies ServerProvider;
      const missingProvider = {
        ...previousProvider,
        status: "error",
        installed: false,
        auth: { status: "unknown" },
        checkedAt: "2026-07-17T00:03:00.000Z",
        version: null,
        models: [],
        message: "OpenCode CLI (`opencode`) is not installed or not on PATH.",
      } satisfies ServerProvider;
      const authoritativeProvider = {
        ...previousProvider,
        checkedAt: "2026-07-17T00:04:00.000Z",
        models: [previousProvider.models[0]!],
      } satisfies ServerProvider;
      const failedProvider = {
        ...authoritativeProvider,
        status: "error",
        auth: { status: "unknown" },
        checkedAt: "2026-07-17T00:05:00.000Z",
        models: [],
        message: "Failed to refresh OpenCode models.",
      } satisfies ServerProvider;

      assert.deepStrictEqual(
        ProviderRegistry.mergeProviderSnapshot(previousProvider, pendingProvider).models,
        [...previousProvider.models],
      );
      assert.deepStrictEqual(
        ProviderRegistry.mergeProviderSnapshot(previousProvider, loggedOutProvider).models,
        [],
      );
      assert.deepStrictEqual(
        ProviderRegistry.mergeProviderSnapshot(previousProvider, loggedOutProvider).slashCommands,
        [],
      );
      assert.deepStrictEqual(
        ProviderRegistry.mergeProviderSnapshot(previousProvider, loggedOutProvider).skills,
        [],
      );
      assert.deepStrictEqual(
        ProviderRegistry.mergeProviderSnapshot(previousProvider, missingProvider).models,
        [],
      );

      const afterRemoval = ProviderRegistry.mergeProviderSnapshot(
        previousProvider,
        authoritativeProvider,
      );
      const afterFailure = ProviderRegistry.mergeProviderSnapshot(afterRemoval, failedProvider);

      assert.deepStrictEqual(afterFailure.models, [authoritativeProvider.models[0]!]);
    });

    describe("Pi model inventories", () => {
      const defaultModel = {
        slug: "default",
        name: "Pi default",
        isCustom: false,
        capabilities: null,
      } as const;
      const currentModel = {
        slug: "openai/gpt-6.1-sol",
        name: "GPT-6.1-Sol",
        isCustom: false,
        capabilities: null,
      } as const;
      const removedModel = {
        slug: "openrouter/google/gemini-2.5-pro",
        name: "Google: Gemini 2.5 Pro",
        isCustom: false,
        capabilities: null,
      } as const;
      const customModel = {
        slug: "custom-model",
        name: "Custom model",
        isCustom: true,
        capabilities: null,
      } as const;
      const cachedProvider = {
        instanceId: ProviderInstanceId.make("pi-personal"),
        driver: ProviderDriverKind.make("pi"),
        status: "ready",
        enabled: true,
        installed: true,
        auth: { status: "authenticated", type: "pi" },
        checkedAt: "2026-10-03T00:00:00.000Z",
        version: "1.0.0",
        models: [
          defaultModel,
          currentModel,
          removedModel,
          { ...customModel, slug: "removed-custom" },
        ],
        slashCommands: [],
        skills: [],
      } satisfies ServerProvider;
      const refreshedProvider = {
        ...cachedProvider,
        checkedAt: "2026-10-03T00:01:00.000Z",
        models: [defaultModel, currentModel, customModel],
      } satisfies ServerProvider;
      const pendingProvider = {
        ...cachedProvider,
        status: "warning",
        version: null,
        auth: { status: "unknown" },
        models: [defaultModel, customModel],
      } satisfies ServerProvider;
      const failedProvider = {
        ...pendingProvider,
        checkedAt: "2026-10-03T00:02:00.000Z",
        status: "ready",
        version: "1.0.0",
        message: "Pi is available, but SSHCode could not refresh its models and commands.",
      } satisfies ServerProvider;

      it("drops disconnected Pi upstream models after successful discovery", () => {
        assert.deepStrictEqual(
          ProviderRegistry.mergeProviderSnapshot(cachedProvider, refreshedProvider).models,
          refreshedProvider.models,
        );
      });

      it("clears discovered Pi models when successful discovery finds no usable models", () => {
        const signedOutProvider = {
          ...refreshedProvider,
          status: "warning",
          auth: { status: "unauthenticated", type: "pi" },
          models: [defaultModel, customModel],
        } satisfies ServerProvider;

        assert.deepStrictEqual(
          ProviderRegistry.mergeProviderSnapshot(cachedProvider, signedOutProvider).models,
          signedOutProvider.models,
        );
      });

      it("retains Pi inventories during incomplete probes without restoring removed custom models", () => {
        const incompleteProviders = [
          pendingProvider,
          { ...pendingProvider, installed: false },
          failedProvider,
          { ...failedProvider, status: "error" },
        ] satisfies ReadonlyArray<ServerProvider>;

        for (const provider of incompleteProviders) {
          assert.deepStrictEqual(
            ProviderRegistry.mergeProviderSnapshot(cachedProvider, provider).models,
            [defaultModel, customModel, currentModel, removedModel],
          );
        }
      });

      it("does not restore disconnected Pi models after a later discovery failure", () => {
        const afterRemoval = ProviderRegistry.mergeProviderSnapshot(
          cachedProvider,
          refreshedProvider,
        );
        assert.deepStrictEqual(
          ProviderRegistry.mergeProviderSnapshot(afterRemoval, failedProvider).models,
          [defaultModel, customModel, currentModel],
        );
      });

      it.effect(
        "persists Pi inventory removals across failed refreshes and registry restarts",
        () =>
          Effect.gen(function* () {
            const config = yield* ServerConfig.ServerConfig;
            const filePath = yield* resolveProviderStatusCachePath({
              cacheDir: config.providerStatusCacheDir,
              instanceId: cachedProvider.instanceId,
            });
            yield* writeProviderStatusCache({ filePath, provider: cachedProvider });
            const nextProvider = yield* Ref.make<ServerProvider>(refreshedProvider);
            const instance = {
              instanceId: cachedProvider.instanceId,
              driverKind: cachedProvider.driver,
              continuationIdentity: {
                driverKind: cachedProvider.driver,
                continuationKey: "pi:instance:pi-personal",
              },
              displayName: undefined,
              enabled: true,
              snapshot: {
                resolveMaintenance: () =>
                  Effect.succeed(
                    makeManualOnlyProviderMaintenanceCapabilities({
                      provider: cachedProvider.driver,
                      packageName: null,
                    }),
                  ),
                getSnapshot: Effect.succeed(pendingProvider),
                refresh: Ref.get(nextProvider),
                streamChanges: Stream.empty,
                applyUsageLimits: () => Effect.void,
              },
              orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
              textGeneration: {} as ProviderInstance["textGeneration"],
            } satisfies ProviderInstance;
            const layerInstanceRegistry = Layer.succeed(
              ProviderInstanceRegistry.ProviderInstanceRegistry,
              {
                getInstance: (id) =>
                  Effect.succeed(id === instance.instanceId ? instance : undefined),
                listInstances: Effect.succeed([instance]),
                listUnavailable: Effect.succeed([]),
                streamChanges: Stream.empty,
                subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), PubSub.subscribe),
              },
            );
            const retainedModels = [defaultModel, customModel, currentModel];

            for (const restarted of [false, true]) {
              yield* Effect.gen(function* () {
                const registry = yield* ProviderRegistry.ProviderRegistry;
                assert.deepStrictEqual(
                  (yield* registry.getProviders)[0]?.models,
                  restarted
                    ? retainedModels
                    : [defaultModel, customModel, currentModel, removedModel],
                );

                yield* registry.refreshInstance(instance.instanceId);
                assert.deepStrictEqual(
                  (yield* readProviderStatusCache(filePath))?.models,
                  restarted ? retainedModels : refreshedProvider.models,
                );

                yield* Ref.set(nextProvider, failedProvider);
                const afterFailure = yield* registry.refreshInstance(instance.instanceId);
                assert.deepStrictEqual(afterFailure[0]?.models, retainedModels);
                assert.deepStrictEqual(
                  (yield* readProviderStatusCache(filePath))?.models,
                  retainedModels,
                );
              }).pipe(
                Effect.provide(ProviderRegistry.layer.pipe(Layer.provide(layerInstanceRegistry))),
                Effect.scoped,
              );
            }
          }).pipe(
            Effect.provide(
              ServerConfig.layerTest(process.cwd(), {
                prefix: "t3-pi-model-cache-",
              }).pipe(Layer.provideMerge(NodeServices.layer)),
            ),
          ),
      );
    });

    describe("Codex model inventories", () => {
      const cachedProvider = {
        instanceId: ProviderInstanceId.make("codex-personal"),
        driver: ProviderDriverKind.make("codex"),
        status: "ready",
        enabled: true,
        installed: true,
        auth: { status: "authenticated" },
        checkedAt: "2026-09-04T19:00:00.000Z",
        version: "0.153.3",
        models: ["nova-alpha", "joule-alpha", "kindle-alpha", "ultima-alpha", "solstice-alpha"].map(
          (slug) => ({ slug, name: slug, isCustom: false, capabilities: null }),
        ),
        slashCommands: [],
        skills: [],
      } satisfies ServerProvider;
      const customModel = {
        slug: "custom-model",
        name: "Custom model",
        isCustom: true,
        capabilities: null,
      } as const;
      const refreshedProvider = {
        ...cachedProvider,
        checkedAt: "2026-09-04T19:01:00.000Z",
        models: [
          { slug: "gpt-6-astra", name: "GPT 6 Astra", isCustom: false, capabilities: null },
          cachedProvider.models[0]!,
          customModel,
        ],
      } satisfies ServerProvider;
      const pendingProvider = {
        ...cachedProvider,
        status: "warning",
        installed: false,
        auth: { status: "unknown" },
        models: [customModel],
      } satisfies ServerProvider;
      const failedProvider = {
        ...pendingProvider,
        checkedAt: "2026-09-04T19:02:00.000Z",
        status: "error",
        installed: true,
      } satisfies ServerProvider;

      it("drops retired alpha models after discovery, including without OpenAI authentication", () => {
        for (const authStatus of ["authenticated", "unknown"] as const) {
          assert.deepStrictEqual(
            ProviderRegistry.mergeProviderSnapshot(cachedProvider, {
              ...refreshedProvider,
              auth: { status: authStatus },
            }).models,
            refreshedProvider.models,
          );
        }
      });

      it("keeps discovered models during startup and failed probes without restoring removed custom models", () => {
        for (const provider of [pendingProvider, failedProvider]) {
          assert.deepStrictEqual(
            ProviderRegistry.mergeProviderSnapshot(
              {
                ...cachedProvider,
                models: [...cachedProvider.models, { ...customModel, slug: "removed-custom" }],
              },
              provider,
            ).models,
            [customModel, ...cachedProvider.models],
          );
        }
      });

      it("clears discovered models after sign-out, disable, uninstall, or empty discovery", () => {
        const emptyProvider = { ...refreshedProvider, models: [customModel] };
        const clearedProviders = [
          { ...emptyProvider, status: "error", auth: { status: "unauthenticated" } },
          { ...emptyProvider, status: "disabled", enabled: false },
          { ...emptyProvider, status: "error", installed: false, auth: { status: "unknown" } },
          emptyProvider,
          { ...emptyProvider, models: [] },
        ] satisfies ReadonlyArray<ServerProvider>;

        for (const provider of clearedProviders) {
          assert.deepStrictEqual(
            ProviderRegistry.mergeProviderSnapshot(cachedProvider, provider).models,
            provider.models,
          );
        }
      });

      it.effect("persists removals across failed refreshes and registry restarts", () =>
        Effect.gen(function* () {
          const config = yield* ServerConfig.ServerConfig;
          const filePath = yield* resolveProviderStatusCachePath({
            cacheDir: config.providerStatusCacheDir,
            instanceId: cachedProvider.instanceId,
          });
          yield* writeProviderStatusCache({ filePath, provider: cachedProvider });
          const nextProvider = yield* Ref.make<ServerProvider>(refreshedProvider);
          const instance = {
            instanceId: cachedProvider.instanceId,
            driverKind: cachedProvider.driver,
            continuationIdentity: {
              driverKind: cachedProvider.driver,
              continuationKey: "codex:instance:codex-personal",
            },
            displayName: undefined,
            enabled: true,
            snapshot: {
              resolveMaintenance: () =>
                Effect.succeed(
                  makeManualOnlyProviderMaintenanceCapabilities({
                    provider: cachedProvider.driver,
                    packageName: null,
                  }),
                ),
              getSnapshot: Effect.succeed(pendingProvider),
              refresh: Ref.get(nextProvider),
              streamChanges: Stream.empty,
              applyUsageLimits: () => Effect.void,
            },
            orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
            textGeneration: {} as ProviderInstance["textGeneration"],
          } satisfies ProviderInstance;
          const layerInstanceRegistry = Layer.succeed(
            ProviderInstanceRegistry.ProviderInstanceRegistry,
            {
              getInstance: (id) =>
                Effect.succeed(id === instance.instanceId ? instance : undefined),
              listInstances: Effect.succeed([instance]),
              listUnavailable: Effect.succeed([]),
              streamChanges: Stream.empty,
              subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), PubSub.subscribe),
            },
          );
          const retainedModels = [
            customModel,
            ...refreshedProvider.models.filter((model) => !model.isCustom),
          ];

          for (const restarted of [false, true]) {
            yield* Effect.gen(function* () {
              const registry = yield* ProviderRegistry.ProviderRegistry;
              const expectedModels = restarted
                ? retainedModels
                : [customModel, ...cachedProvider.models];
              assert.deepStrictEqual((yield* registry.getProviders)[0]?.models, expectedModels);

              yield* registry.refreshInstance(instance.instanceId);
              assert.deepStrictEqual(
                (yield* readProviderStatusCache(filePath))?.models,
                restarted ? retainedModels : refreshedProvider.models,
              );

              yield* Ref.set(nextProvider, failedProvider);
              const afterFailure = yield* registry.refreshInstance(instance.instanceId);
              assert.deepStrictEqual(afterFailure[0]?.models, retainedModels);
              assert.deepStrictEqual(
                (yield* readProviderStatusCache(filePath))?.models,
                retainedModels,
              );
            }).pipe(
              Effect.provide(ProviderRegistry.layer.pipe(Layer.provide(layerInstanceRegistry))),
              Effect.scoped,
            );
          }
        }).pipe(
          Effect.provide(
            ServerConfig.layerTest(process.cwd(), {
              prefix: "t3-codex-retired-model-cache-",
            }).pipe(Layer.provideMerge(NodeServices.layer)),
          ),
        ),
      );
    });

    describe("Antigravity model inventories", () => {
      const previousProvider = {
        instanceId: ProviderInstanceId.make("antigravity-personal"),
        driver: ProviderDriverKind.make("antigravity"),
        status: "ready",
        enabled: true,
        installed: true,
        auth: { status: "authenticated" },
        checkedAt: "2026-09-02T00:00:00.000Z",
        version: "0.1.3",
        models: [
          {
            slug: "gemini-3.1-pro-high",
            name: "Gemini 3.1 Pro High",
            isCustom: false,
            capabilities: null,
          },
          {
            slug: "gemini-3-flash",
            name: "Gemini 3 Flash",
            isCustom: false,
            capabilities: null,
          },
        ],
        slashCommands: [],
        skills: [],
      } as const satisfies ServerProvider;

      it("keeps an incomplete inventory only for the same account", () => {
        const auth = {
          ...previousProvider.auth,
          type: "oauth-personal",
          email: "first@example.com",
        };
        const saved = { ...previousProvider, auth };
        const next = { ...saved, models: [], modelsIncomplete: true as const };
        const merged = (snapshot: ServerProvider) =>
          ProviderRegistry.mergeProviderSnapshot(saved, snapshot).models;
        assert.deepStrictEqual(merged(next), saved.models);
        assert.isEmpty(merged({ ...next, auth: { ...auth, email: "other@example.com" } }));
        assert.isEmpty(merged({ ...next, auth: { ...auth, type: "agent-platform" } }));
        assert.isEmpty(merged({ ...next, auth: { status: "unauthenticated" } }));
        assert.isEmpty(merged({ ...next, enabled: false }));
        assert.isEmpty(merged({ ...saved, models: [] }));
      });

      it("removes unavailable models after a successful refresh", () => {
        for (const status of ["ready", "warning"] as const) {
          const refreshedProvider = {
            ...previousProvider,
            status,
            checkedAt: "2026-09-02T00:01:00.000Z",
            models: [previousProvider.models[1]],
          } satisfies ServerProvider;
          const afterRefresh = ProviderRegistry.mergeProviderSnapshot(
            previousProvider,
            refreshedProvider,
          );

          assert.deepStrictEqual(afterRefresh.models, refreshedProvider.models);

          const afterFailure = ProviderRegistry.mergeProviderSnapshot(afterRefresh, {
            ...refreshedProvider,
            status: "error",
            auth: { status: "unknown" },
            models: [],
          });
          assert.deepStrictEqual(afterFailure.models, refreshedProvider.models);
        }
      });

      it("keeps cached models during health checks and temporary failures", () => {
        for (const installed of [false, true]) {
          const pendingProvider = {
            ...previousProvider,
            status: "warning",
            installed,
            auth: { status: "unknown" },
            checkedAt: "2026-09-02T00:01:00.000Z",
            version: installed ? previousProvider.version : null,
            models: [],
          } satisfies ServerProvider;

          assert.deepStrictEqual(
            ProviderRegistry.mergeProviderSnapshot(previousProvider, pendingProvider).models,
            previousProvider.models,
          );
        }

        for (const authStatus of ["unknown", "authenticated"] as const) {
          const failedProvider = {
            ...previousProvider,
            status: "error",
            auth: { status: authStatus },
            checkedAt: "2026-09-02T00:02:00.000Z",
            models: [],
          } satisfies ServerProvider;

          assert.deepStrictEqual(
            ProviderRegistry.mergeProviderSnapshot(previousProvider, failedProvider).models,
            previousProvider.models,
          );
        }
      });

      it("clears models after sign-out, disable, uninstall, or an empty successful refresh", () => {
        const emptyProvider = {
          ...previousProvider,
          checkedAt: "2026-09-02T00:01:00.000Z",
          models: [],
        } satisfies ServerProvider;
        const clearedProviders = [
          { ...emptyProvider, status: "warning", auth: { status: "unauthenticated" } },
          { ...emptyProvider, status: "error", auth: { status: "unauthenticated" } },
          { ...emptyProvider, status: "disabled", enabled: false },
          { ...emptyProvider, status: "error", enabled: false },
          { ...emptyProvider, status: "error", installed: false, auth: { status: "unknown" } },
          emptyProvider,
        ] satisfies ReadonlyArray<ServerProvider>;

        for (const provider of clearedProviders) {
          const afterRemoval = ProviderRegistry.mergeProviderSnapshot(previousProvider, provider);
          assert.deepStrictEqual(afterRemoval.models, []);

          const afterFailure = ProviderRegistry.mergeProviderSnapshot(afterRemoval, {
            ...emptyProvider,
            status: "error",
            auth: { status: "unknown" },
          });
          assert.deepStrictEqual(afterFailure.models, []);
        }
      });
    });

    it("publishes a newly selected ACP version while model discovery is still refreshing", () => {
      const previous = {
        instanceId: ProviderInstanceId.make("acpRegistry_qwen_code"),
        driver: ProviderDriverKind.make("acpRegistry"),
        enabled: true,
        installed: true,
        status: "ready",
        auth: { status: "authenticated" },
        checkedAt: "2026-11-26T23:00:00.000Z",
        version: "0.28.4",
        models: [],
        slashCommands: [],
        skills: [],
      } as const satisfies ServerProvider;
      const refreshed = {
        ...previous,
        auth: { status: "unknown" },
        checkedAt: "2026-11-26T23:01:00.000Z",
        version: "0.28.7",
        refreshing: true,
      } as const satisfies ServerProvider;

      const merged = ProviderRegistry.mergeProviderSnapshot(previous, refreshed);
      assert.strictEqual(merged.version, "0.28.7");
      assert.strictEqual(merged.checkedAt, refreshed.checkedAt);
      assert.strictEqual(merged.refreshing, true);
      assert.strictEqual(
        ProviderRegistry.mergeProviderSnapshot(previous, { ...refreshed, version: null }).version,
        previous.version,
      );
    });

    describe("Antigravity saved account", () => {
      const signedIn = {
        instanceId: ProviderInstanceId.make("antigravity-personal"),
        driver: ProviderDriverKind.make("antigravity"),
        status: "ready",
        enabled: true,
        installed: true,
        auth: { status: "authenticated", type: "oauth-personal", label: "Google account" },
        checkedAt: "2026-09-05T00:00:00.000Z",
        version: "agy_acp_server_1.1.1",
        models: [
          {
            slug: "gemini-3.7-flash-high",
            name: "Gemini 3.7 Flash",
            isCustom: false,
            capabilities: null,
          },
        ],
        slashCommands: [{ name: "plan" }],
        skills: [],
      } as const satisfies ServerProvider;
      const uncheckedMessage =
        "Antigravity is installed. Google account access is not checked yet.";
      const restartProbe = {
        ...signedIn,
        status: "warning",
        auth: { status: "unknown" },
        checkedAt: "2026-09-05T00:01:00.000Z",
        message: uncheckedMessage,
        models: [],
      } as const satisfies ServerProvider;

      it("keeps the saved Google account through restart health checks", () => {
        const merged = ProviderRegistry.mergeProviderSnapshot(signedIn, restartProbe);
        const { message: _uncheckedMessage, ...probeWithoutMessage } = restartProbe;
        assert.deepStrictEqual(merged, {
          ...probeWithoutMessage,
          status: "ready",
          auth: signedIn.auth,
          models: signedIn.models,
        });
        assert.equal("message" in merged, false);
        // The next periodic probe reads the merged snapshot as its previous state.
        assert.deepStrictEqual(
          ProviderRegistry.mergeProviderSnapshot(merged, restartProbe),
          merged,
        );
      });

      it("keeps advertised Antigravity commands available to a new workspace after restart", () => {
        const slashCommands = [{ name: "swarm" }];
        const unchecked = { ...restartProbe, slashCommands: [] };
        const merged = ProviderRegistry.mergeProviderSnapshot(
          { ...signedIn, slashCommands },
          unchecked,
        );
        assert.deepStrictEqual(merged.slashCommands, slashCommands);
        const scanned = ProviderRegistry.upsertProviderWorkspaceSnapshot(
          merged,
          "/fresh",
          unchecked,
        );
        assert.deepStrictEqual(scanned.workspaceSnapshots?.[0]?.slashCommands, slashCommands);

        const emptyAdvertisement = { ...signedIn, slashCommands: [] };
        assert.deepStrictEqual(
          ProviderRegistry.mergeProviderSnapshot(scanned, emptyAdvertisement).slashCommands,
          [],
        );
        assert.deepStrictEqual(
          ProviderRegistry.mergeProviderSnapshot(merged, { ...unchecked, version: "1.6.0" })
            .slashCommands,
          [],
        );
      });

      it("carries the account through the boot probe and a failed probe without hiding them", () => {
        const booting = {
          ...restartProbe,
          installed: false,
          version: null,
          message: "Checking Antigravity availability.",
        } satisfies ServerProvider;
        assert.deepStrictEqual(ProviderRegistry.mergeProviderSnapshot(signedIn, booting), {
          ...booting,
          auth: signedIn.auth,
          models: signedIn.models,
        });

        const failed = {
          ...restartProbe,
          status: "error",
          message: "Antigravity did not respond to its local health check within 90 seconds.",
        } satisfies ServerProvider;
        assert.deepStrictEqual(ProviderRegistry.mergeProviderSnapshot(signedIn, failed), {
          ...failed,
          auth: signedIn.auth,
          models: signedIn.models,
        });
      });

      it("does not invent an account after sign-out, disable, uninstall, or for other providers", () => {
        const untouched = [
          { ...restartProbe, auth: { status: "unauthenticated" } },
          { ...restartProbe, status: "disabled", enabled: false },
          { ...restartProbe, status: "error", installed: false },
          { ...restartProbe, driver: ProviderDriverKind.make("codex") },
          // The instance was rebuilt with another sign-in method.
          { ...restartProbe, auth: { status: "unknown", type: "gemini-api-key" } },
        ] satisfies ReadonlyArray<ServerProvider>;
        for (const next of untouched) {
          const merged = ProviderRegistry.mergeProviderSnapshot(signedIn, next);
          assert.deepStrictEqual(merged.auth, next.auth);
          assert.equal(merged.status, next.status);
          assert.equal(merged.message, next.message);
        }
        assert.deepStrictEqual(
          ProviderRegistry.mergeProviderSnapshot(
            { ...signedIn, auth: { status: "unknown" } },
            restartProbe,
          ).auth,
          { status: "unknown" },
        );
        assert.equal(
          ProviderRegistry.mergeProviderSnapshot(
            { ...signedIn, driver: ProviderDriverKind.make("codex") },
            restartProbe,
          ).auth.status,
          "unknown",
        );
        assert.deepStrictEqual(
          ProviderRegistry.mergeProviderSnapshot(signedIn, {
            ...restartProbe,
            auth: { status: "unknown", type: "oauth-personal" },
          }).auth,
          signedIn.auth,
        );
      });

      it("keeps scanned folders through health checks until Antigravity cannot run", () => {
        const scanned = ["/project", "/plain"].reduce<ServerProvider>(
          (provider, cwd) =>
            ProviderRegistry.upsertProviderWorkspaceSnapshot(provider, cwd, {
              ...signedIn,
              skills: [{ name: "review", path: `${cwd}/SKILL.md`, enabled: true }],
            }),
          signedIn,
        );
        const healthCheck = { ...signedIn, checkedAt: "2026-09-05T00:01:00.000Z" };
        const sessionFolder = {
          cwd: "/project",
          checkedAt: healthCheck.checkedAt,
          slashCommands: [{ name: "swarm" }],
          skills: [],
        };
        const kept = [
          healthCheck,
          restartProbe,
          { ...restartProbe, installed: false, version: null },
        ] satisfies ReadonlyArray<ServerProvider>;
        for (const next of kept) {
          assert.deepStrictEqual(
            ProviderRegistry.mergeProviderSnapshot(scanned, { ...next, workspaceSnapshots: [] })
              .workspaceSnapshots,
            scanned.workspaceSnapshots,
          );
        }
        assert.deepStrictEqual(
          ProviderRegistry.mergeProviderSnapshot(scanned, {
            ...healthCheck,
            workspaceSnapshots: [sessionFolder],
          }).workspaceSnapshots,
          [...scanned.workspaceSnapshots!.slice(1), sessionFolder],
        );
        const cleared = [
          { ...healthCheck, auth: { status: "unauthenticated" } },
          { ...healthCheck, status: "disabled", enabled: false },
          { ...healthCheck, status: "error", installed: false },
        ] satisfies ReadonlyArray<ServerProvider>;
        for (const next of cleared) {
          assert.deepStrictEqual(
            ProviderRegistry.mergeProviderSnapshot(scanned, { ...next, workspaceSnapshots: [] })
              .workspaceSnapshots,
            [],
          );
        }
      });
    });

    it("fills missing capabilities from the previous provider snapshot", () => {
      const previousProvider = {
        instanceId: ProviderInstanceId.make("cursor"),
        driver: ProviderDriverKind.make("cursor"),
        status: "ready",
        enabled: true,
        installed: true,
        auth: { status: "authenticated" },
        checkedAt: "2026-04-14T00:00:00.000Z",
        version: "2026.04.09-f2b0fcd",
        models: [
          {
            slug: "claude-opus-4-6",
            name: "Opus 4.6",
            isCustom: false,
            capabilities: createModelCapabilities({
              optionDescriptors: [
                selectDescriptor("reasoning", "Reasoning", [
                  { id: "high", label: "High", isDefault: true },
                ]),
                booleanDescriptor("fastMode", "Fast Mode"),
                booleanDescriptor("thinking", "Thinking"),
              ],
            }),
          },
        ],
        slashCommands: [],
        skills: [],
      } as const satisfies ServerProvider;
      const refreshedProvider = {
        ...previousProvider,
        checkedAt: "2026-04-14T00:01:00.000Z",
        models: [
          {
            slug: "claude-opus-4-6",
            name: "Opus 4.6",
            isCustom: false,
            capabilities: createModelCapabilities({
              optionDescriptors: [],
            }),
          },
        ],
      } satisfies ServerProvider;

      assert.deepStrictEqual(
        ProviderRegistry.mergeProviderSnapshot(previousProvider, refreshedProvider).models,
        [...previousProvider.models],
      );
    });

    it.effect("does not run provider probes during layer construction", () =>
      Effect.gen(function* () {
        const codexDriver = ProviderDriverKind.make("codex");
        const codexInstanceId = ProviderInstanceId.make("codex");
        const initialProvider = {
          instanceId: codexInstanceId,
          driver: codexDriver,
          status: "warning",
          enabled: true,
          installed: false,
          auth: { status: "unknown" },
          checkedAt: "2026-06-10T00:00:00.000Z",
          version: null,
          message: "Checking Codex provider status.",
          models: [],
          slashCommands: [],
          skills: [],
        } as const satisfies ServerProvider;
        const refreshCalls = yield* Ref.make(0);
        const instance = {
          instanceId: codexInstanceId,
          driverKind: codexDriver,
          continuationIdentity: {
            driverKind: codexDriver,
            continuationKey: "codex:instance:codex",
          },
          displayName: undefined,
          enabled: true,
          snapshot: {
            resolveMaintenance: () =>
              Effect.succeed(
                makeManualOnlyProviderMaintenanceCapabilities({
                  provider: codexDriver,
                  packageName: null,
                }),
              ),
            getSnapshot: Effect.succeed(initialProvider),
            refresh: Ref.update(refreshCalls, (count) => count + 1).pipe(
              Effect.andThen(Effect.never),
            ),
            streamChanges: Stream.empty,
            applyUsageLimits: () => Effect.void,
          },
          orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
          textGeneration: {} as ProviderInstance["textGeneration"],
        } satisfies ProviderInstance;
        const layerInstanceRegistry = Layer.succeed(
          ProviderInstanceRegistry.ProviderInstanceRegistry,
          {
            getInstance: (instanceId) =>
              Effect.succeed(instanceId === codexInstanceId ? instance : undefined),
            listInstances: Effect.succeed([instance]),
            listUnavailable: Effect.succeed([]),
            streamChanges: Stream.empty,
            subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), PubSub.subscribe),
          },
        );
        const scope = yield* Scope.make();
        yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
        const runtimeServices = yield* Layer.build(
          ProviderRegistry.layer.pipe(
            Layer.provideMerge(layerInstanceRegistry),
            Layer.provideMerge(
              ServerConfig.layerTest(process.cwd(), {
                prefix: "t3-provider-registry-background-refresh-",
              }),
            ),
            Layer.provideMerge(NodeServices.layer),
          ),
        ).pipe(Scope.provide(scope));
        yield* Effect.gen(function* () {
          const registry = yield* ProviderRegistry.ProviderRegistry;
          assert.deepStrictEqual(yield* registry.getProviders, [initialProvider]);
          assert.strictEqual(yield* Ref.get(refreshCalls), 0);
        }).pipe(Effect.provide(runtimeServices));
      }),
    );

    it.effect("deduplicates cwd probes and clears snapshots when an instance rebuilds", () =>
      Effect.gen(function* () {
        const driver = ProviderDriverKind.make("codex");
        const instanceId = ProviderInstanceId.make("codex");
        const machineProvider = {
          instanceId,
          driver,
          status: "ready",
          enabled: true,
          installed: true,
          auth: { status: "authenticated" },
          checkedAt: "2026-06-10T00:00:00.000Z",
          version: "1.0.0",
          models: [],
          slashCommands: [{ name: "global" }],
          skills: [{ name: "global", path: "/global/SKILL.md", enabled: true }],
        } as const satisfies ServerProvider;
        const scopedProvider = {
          ...machineProvider,
          checkedAt: "2026-06-10T00:01:00.000Z",
          slashCommands: [{ name: "project" }],
          skills: [{ name: "project", path: "/workspace/SKILL.md", enabled: true }],
        } as const satisfies ServerProvider;
        const pendingScopedProvider = {
          ...scopedProvider,
          status: "error",
          installed: false,
          slashCommands: [],
        } as const satisfies ServerProvider;
        const snapshotCalls = yield* Ref.make(0);
        const scopedResult = yield* Ref.make<ProviderWorkspaceSnapshot>({
          ...scopedProvider,
          status: "error",
          slashCommands: [COMPACT_SLASH_COMMAND],
          slashCommandsPending: true,
        });
        const cacheInvalidations = yield* Ref.make(0);
        const scanGate = yield* Ref.make<{
          readonly started: Deferred.Deferred<void>;
          readonly release: Deferred.Deferred<void>;
        } | null>(null);
        const returnPendingSnapshot = yield* Ref.make(true);
        const probeStarted = yield* Deferred.make<void>();
        const releaseProbe = yield* Deferred.make<void>();
        const makeInstance = (
          provider: ServerProvider,
          snapshotForCwd: NonNullable<ProviderInstance["snapshotForCwd"]>,
        ): ProviderInstance => ({
          instanceId,
          driverKind: driver,
          continuationIdentity: {
            driverKind: driver,
            continuationKey: "codex:instance:codex",
          },
          displayName: undefined,
          enabled: true,
          snapshot: {
            resolveMaintenance: () =>
              Effect.succeed(
                makeManualOnlyProviderMaintenanceCapabilities({
                  provider: driver,
                  packageName: null,
                }),
              ),
            getSnapshot: Effect.succeed(provider),
            refresh: Effect.succeed(provider),
            streamChanges: Stream.empty,
            applyUsageLimits: () => Effect.void,
          },
          snapshotForCwd,
          invalidateCaches: Ref.update(cacheInvalidations, (count) => count + 1),
          orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
          textGeneration: {} as ProviderInstance["textGeneration"],
        });
        const firstInstance = makeInstance(machineProvider, () =>
          Effect.gen(function* () {
            yield* Ref.update(snapshotCalls, (count) => count + 1);
            if (yield* Ref.get(returnPendingSnapshot)) return pendingScopedProvider;
            yield* Deferred.succeed(probeStarted, undefined);
            yield* Deferred.await(releaseProbe);
            const result = yield* Ref.get(scopedResult);
            const gate = yield* Ref.getAndSet(scanGate, null);
            if (gate) {
              yield* Deferred.succeed(gate.started, undefined);
              yield* Deferred.await(gate.release);
            }
            return result;
          }),
        );
        const rebuiltProvider = {
          ...machineProvider,
          checkedAt: "2026-06-10T00:02:00.000Z",
          status: "warning",
          installed: false,
          auth: { status: "unknown" },
        } satisfies ServerProvider;
        const rebuiltInstance = makeInstance(rebuiltProvider, () =>
          Ref.update(snapshotCalls, (count) => count + 1).pipe(Effect.as(scopedProvider)),
        );
        const registryChanges = yield* PubSub.unbounded<void>();
        const instancesRef = yield* Ref.make<ReadonlyArray<ProviderInstance>>([firstInstance]);
        const layerInstanceRegistry = Layer.succeed(
          ProviderInstanceRegistry.ProviderInstanceRegistry,
          {
            getInstance: (requestedId) =>
              Ref.get(instancesRef).pipe(
                Effect.map((instances) =>
                  instances.find((instance) => instance.instanceId === requestedId),
                ),
              ),
            listInstances: Ref.get(instancesRef),
            listUnavailable: Effect.succeed([]),
            streamChanges: Stream.fromPubSub(registryChanges),
            subscribeChanges: PubSub.subscribe(registryChanges),
          },
        );
        const scope = yield* Scope.make();
        yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
        const runtimeServices = yield* Layer.build(
          ProviderRegistry.layer.pipe(
            Layer.provideMerge(layerInstanceRegistry),
            Layer.provideMerge(
              ServerConfig.layerTest(process.cwd(), {
                prefix: "t3-provider-registry-workspace-snapshot-",
              }),
            ),
            Layer.provideMerge(NodeServices.layer),
          ),
        ).pipe(Scope.provide(scope));

        yield* Effect.gen(function* () {
          const registry = yield* ProviderRegistry.ProviderRegistry;
          yield* registry.refreshWorkspaceSnapshot({ instanceId, cwd: "/workspace" });
          assert.strictEqual((yield* registry.getProviders)[0]?.workspaceSnapshots, undefined);
          yield* Ref.set(returnPendingSnapshot, false);
          const workspaceUpdate = yield* registry.streamChanges.pipe(
            Stream.runHead,
            Effect.forkChild,
          );
          yield* Effect.yieldNow;
          const firstRefresh = yield* registry
            .refreshWorkspaceSnapshot({ instanceId, cwd: "/workspace" })
            .pipe(Effect.forkChild);
          yield* Deferred.await(probeStarted);
          const duplicateRefresh = yield* registry
            .refreshWorkspaceSnapshot({ instanceId, cwd: "/workspace" })
            .pipe(Effect.forkChild);
          yield* Effect.yieldNow;
          assert.strictEqual(yield* Ref.get(snapshotCalls), 2);
          yield* Deferred.succeed(releaseProbe, undefined);
          yield* Fiber.join(firstRefresh);
          yield* Fiber.join(duplicateRefresh);
          const published = yield* Fiber.join(workspaceUpdate);
          assert.strictEqual(published._tag, "Some");
          const providers = yield* registry.getProviders;
          assert.deepStrictEqual(providers[0]?.skills, machineProvider.skills);
          assert.deepStrictEqual(
            providers[0]?.workspaceSnapshots?.[0]?.skills,
            scopedProvider.skills,
          );
          assert.deepStrictEqual(providers[0]?.workspaceSnapshots?.[0]?.slashCommands, [
            COMPACT_SLASH_COMMAND,
          ]);
          assert.strictEqual(providers[0]?.workspaceSnapshots?.[0]?.slashCommandsPending, true);
          yield* Ref.set(scopedResult, {
            ...scopedProvider,
            status: "error",
            slashCommandsPending: false,
          });
          yield* registry.refreshWorkspaceSnapshot({ instanceId, cwd: "/workspace" });
          assert.strictEqual(yield* Ref.get(snapshotCalls), 3);
          assert.deepStrictEqual(
            (yield* registry.getProviders)[0]?.workspaceSnapshots?.[0]?.slashCommands,
            scopedProvider.slashCommands,
          );
          assert.strictEqual(
            (yield* registry.getProviders)[0]?.workspaceSnapshots?.[0]?.slashCommandsPending,
            undefined,
          );
          yield* registry.refreshWorkspaceSnapshot({ instanceId, cwd: "/workspace" });
          assert.strictEqual(yield* Ref.get(snapshotCalls), 3);
          // Nothing watches skill directories, so an expired scan is redone on use.
          yield* TestClock.adjust(PROVIDER_WORKSPACE_SNAPSHOT_TTL_MS - 1);
          yield* registry.refreshWorkspaceSnapshot({ instanceId, cwd: "/workspace" });
          assert.strictEqual(yield* Ref.get(snapshotCalls), 3);
          yield* TestClock.adjust(1);
          yield* registry.refreshWorkspaceSnapshot({ instanceId, cwd: "/workspace" });
          assert.strictEqual(yield* Ref.get(snapshotCalls), 4);
          const newSkills = [
            ...scopedProvider.skills,
            { name: "added", path: "/workspace/added/SKILL.md", enabled: true },
          ];
          yield* Ref.set(scopedResult, { ...scopedProvider, skills: newSkills });
          yield* registry.refreshWorkspaceSnapshot({
            instanceId,
            cwd: "/workspace",
            fresh: true,
          });
          assert.strictEqual(yield* Ref.get(snapshotCalls), 5);
          assert.strictEqual(yield* Ref.get(cacheInvalidations), 1);
          assert.deepStrictEqual(
            (yield* registry.getProviders)[0]?.workspaceSnapshots?.map((s) => s.skills),
            [newSkills],
          );

          // A slow fresh scan that read older files must not overwrite a
          // newer scan that finished first.
          const slowStarted = yield* Deferred.make<void>();
          const releaseSlow = yield* Deferred.make<void>();
          yield* Ref.set(scanGate, { started: slowStarted, release: releaseSlow });
          yield* Ref.set(scopedResult, scopedProvider);
          const slowScan = yield* registry
            .refreshWorkspaceSnapshot({ instanceId, cwd: "/workspace", fresh: true })
            .pipe(Effect.forkChild);
          yield* Deferred.await(slowStarted);
          const latestSkills = [
            ...newSkills,
            { name: "latest", path: "/workspace/latest/SKILL.md", enabled: true },
          ];
          yield* Ref.set(scopedResult, { ...scopedProvider, skills: latestSkills });
          yield* registry.refreshWorkspaceSnapshot({
            instanceId,
            cwd: "/workspace",
            fresh: true,
          });
          yield* Deferred.succeed(releaseSlow, undefined);
          yield* Fiber.join(slowScan);
          assert.deepStrictEqual(
            (yield* registry.getProviders)[0]?.workspaceSnapshots?.map((s) => s.skills),
            [latestSkills],
          );

          yield* Ref.set(instancesRef, [rebuiltInstance]);
          yield* PubSub.publish(registryChanges, undefined);
          let rebuilt = yield* registry.getProviders;
          for (
            let attempt = 0;
            attempt < 50 && rebuilt[0]?.checkedAt !== rebuiltProvider.checkedAt;
            attempt += 1
          ) {
            yield* Effect.yieldNow;
            rebuilt = yield* registry.getProviders;
          }
          assert.strictEqual(rebuilt[0]?.checkedAt, rebuiltProvider.checkedAt);
          assert.strictEqual(rebuilt[0]?.workspaceSnapshots, undefined);
        }).pipe(Effect.provide(runtimeServices));
      }),
    );

    it.effect("refreshes OpenCode catalogs and preserves other providers", () =>
      Effect.gen(function* () {
        const codexDriver = ProviderDriverKind.make("codex");
        const openCodeDriver = ProviderDriverKind.make("opencode");
        const codexInstanceId = ProviderInstanceId.make("codex");
        const openCodeInstanceId = ProviderInstanceId.make("opencode");
        const codexRefreshCalls = yield* Ref.make(0);
        const openCodeRefreshCalls = yield* Ref.make(0);
        const codexProvider = {
          instanceId: codexInstanceId,
          driver: codexDriver,
          status: "ready",
          enabled: true,
          installed: true,
          auth: { status: "authenticated" },
          checkedAt: "2026-06-10T00:00:00.000Z",
          version: "1.0.0",
          models: [],
          slashCommands: [],
          skills: [],
        } as const satisfies ServerProvider;
        const failedOpenCodeProvider = {
          instanceId: openCodeInstanceId,
          driver: openCodeDriver,
          status: "error",
          enabled: true,
          installed: true,
          auth: { status: "unknown" },
          checkedAt: "2026-06-10T00:00:00.000Z",
          version: "1.0.0",
          message: "Failed to refresh OpenCode models.",
          models: [],
          slashCommands: [],
          skills: [],
        } as const satisfies ServerProvider;
        const recoveredOpenCodeProvider = {
          ...failedOpenCodeProvider,
          status: "ready",
          auth: { status: "authenticated" },
          checkedAt: "2026-06-10T00:01:00.000Z",
          message: "One upstream provider connected through OpenCode.",
          models: [
            {
              slug: "github/gpt-5",
              name: "GPT-5",
              subProvider: "GitHub",
              isCustom: false,
              capabilities: null,
            },
          ],
        } as const satisfies ServerProvider;
        const changedCatalogProvider = {
          ...recoveredOpenCodeProvider,
          checkedAt: "2026-06-10T00:02:00.000Z",
          models: [
            {
              slug: "anthropic/claude-sonnet-4",
              name: "Claude Sonnet 4",
              subProvider: "Anthropic",
              isCustom: false,
              capabilities: null,
            },
          ],
        } as const satisfies ServerProvider;
        const catalogSnapshot = yield* Ref.make<ServerProvider>(recoveredOpenCodeProvider);
        const instances = [
          {
            instanceId: codexInstanceId,
            driverKind: codexDriver,
            continuationIdentity: {
              driverKind: codexDriver,
              continuationKey: "codex:instance:codex",
            },
            displayName: undefined,
            enabled: true,
            snapshot: {
              resolveMaintenance: () =>
                Effect.succeed(
                  makeManualOnlyProviderMaintenanceCapabilities({
                    provider: codexDriver,
                    packageName: null,
                  }),
                ),
              getSnapshot: Effect.succeed(codexProvider),
              refresh: Ref.update(codexRefreshCalls, (count) => count + 1).pipe(
                Effect.as(codexProvider),
              ),
              streamChanges: Stream.empty,
              applyUsageLimits: () => Effect.void,
            },
            orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
            textGeneration: {} as ProviderInstance["textGeneration"],
          },
          {
            instanceId: openCodeInstanceId,
            driverKind: openCodeDriver,
            continuationIdentity: {
              driverKind: openCodeDriver,
              continuationKey: "opencode:instance:opencode",
            },
            displayName: undefined,
            enabled: true,
            snapshot: {
              resolveMaintenance: () =>
                Effect.succeed(
                  makeManualOnlyProviderMaintenanceCapabilities({
                    provider: openCodeDriver,
                    packageName: null,
                  }),
                ),
              getSnapshot: Effect.succeed(failedOpenCodeProvider),
              refresh: Ref.update(openCodeRefreshCalls, (count) => count + 1).pipe(
                Effect.andThen(Ref.get(catalogSnapshot)),
              ),
              streamChanges: Stream.empty,
              applyUsageLimits: () => Effect.void,
            },
            orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
            textGeneration: {} as ProviderInstance["textGeneration"],
          },
        ] satisfies ReadonlyArray<ProviderInstance>;
        const layerInstanceRegistry = Layer.succeed(
          ProviderInstanceRegistry.ProviderInstanceRegistry,
          {
            getInstance: (instanceId) =>
              Effect.succeed(instances.find((instance) => instance.instanceId === instanceId)),
            listInstances: Effect.succeed(instances),
            listUnavailable: Effect.succeed([]),
            streamChanges: Stream.empty,
            subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), PubSub.subscribe),
          },
        );
        const scope = yield* Scope.make();
        yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
        const runtimeServices = yield* Layer.build(
          ProviderRegistry.layer.pipe(
            Layer.provideMerge(layerInstanceRegistry),
            Layer.provideMerge(
              ServerConfig.layerTest(process.cwd(), {
                prefix: "t3-provider-registry-reconnect-refresh-",
              }),
            ),
            Layer.provideMerge(NodeServices.layer),
          ),
        ).pipe(Scope.provide(scope));

        yield* Effect.gen(function* () {
          const registry = yield* ProviderRegistry.ProviderRegistry;
          const initialProviders = yield* registry.getProviders;
          assert.strictEqual(
            initialProviders.find((provider) => provider.instanceId === openCodeInstanceId)?.status,
            "error",
          );

          const recoveredProviders = yield* registry.refresh();
          assert.deepStrictEqual(
            recoveredProviders.find((provider) => provider.instanceId === openCodeInstanceId)
              ?.models,
            recoveredOpenCodeProvider.models,
          );
          assert.deepStrictEqual(
            recoveredProviders.find((provider) => provider.instanceId === codexInstanceId),
            withBundledCompatibility(codexProvider),
          );

          yield* Ref.set(catalogSnapshot, changedCatalogProvider);
          const changedProviders = yield* registry.refresh();
          assert.deepStrictEqual(
            changedProviders.find((provider) => provider.instanceId === openCodeInstanceId)?.models,
            changedCatalogProvider.models,
          );
          assert.deepStrictEqual(
            changedProviders.find((provider) => provider.instanceId === codexInstanceId),
            withBundledCompatibility(codexProvider),
          );
        }).pipe(Effect.provide(runtimeServices));

        assert.strictEqual(yield* Ref.get(codexRefreshCalls), 2);
        assert.strictEqual(yield* Ref.get(openCodeRefreshCalls), 2);
      }),
    );

    it("persists merged provider snapshots for the providers that were refreshed", () => {
      const previousProviders = [
        {
          instanceId: ProviderInstanceId.make("cursor"),
          driver: ProviderDriverKind.make("cursor"),
          status: "ready",
          enabled: true,
          installed: true,
          auth: { status: "authenticated" },
          checkedAt: "2026-04-14T00:00:00.000Z",
          version: "2026.04.09-f2b0fcd",
          models: [
            {
              slug: "claude-opus-4-6",
              name: "Opus 4.6",
              isCustom: false,
              capabilities: createModelCapabilities({
                optionDescriptors: [
                  selectDescriptor("reasoning", "Reasoning", [
                    { id: "high", label: "High", isDefault: true },
                  ]),
                  booleanDescriptor("fastMode", "Fast Mode"),
                  booleanDescriptor("thinking", "Thinking"),
                ],
              }),
            },
          ],
          slashCommands: [],
          skills: [],
        },
        {
          instanceId: ProviderInstanceId.make("codex"),
          driver: ProviderDriverKind.make("codex"),
          status: "ready",
          enabled: true,
          installed: true,
          auth: { status: "authenticated" },
          checkedAt: "2026-04-14T00:00:00.000Z",
          version: "1.0.0",
          models: [],
          slashCommands: [],
          skills: [],
        },
      ] as const satisfies ReadonlyArray<ServerProvider>;
      const refreshedCursor = {
        ...previousProviders[0],
        checkedAt: "2026-04-14T00:01:00.000Z",
        models: [],
      } satisfies ServerProvider;

      const mergedProviders = ProviderRegistry.mergeProviderSnapshots(previousProviders, [
        refreshedCursor,
      ]);
      const persistedProviders = ProviderRegistry.selectProvidersByKind(
        mergedProviders,
        new Set([ProviderDriverKind.make("cursor")]),
      );

      assert.deepStrictEqual(persistedProviders, [
        {
          ...refreshedCursor,
          models: [...previousProviders[0].models],
        },
      ]);
    });

    it.effect("shares one in-flight pass between concurrent untargeted refreshes", () =>
      Effect.gen(function* () {
        const driver = ProviderDriverKind.make("codex");
        const instanceId = ProviderInstanceId.make("codex");
        const provider = {
          instanceId,
          driver,
          status: "ready",
          enabled: true,
          installed: true,
          auth: { status: "authenticated" },
          checkedAt: "2026-06-10T00:00:00.000Z",
          version: "1.0.0",
          models: [],
          slashCommands: [],
          skills: [],
        } as const satisfies ServerProvider;
        const usageReads = yield* Ref.make(0);
        const refreshCalls = yield* Ref.make(0);
        const probeStarted = yield* Deferred.make<void>();
        const releaseProbe = yield* Deferred.make<void>();
        const instances = [
          {
            instanceId,
            driverKind: driver,
            continuationIdentity: { driverKind: driver, continuationKey: "codex:instance:codex" },
            displayName: undefined,
            enabled: true,
            snapshot: {
              resolveMaintenance: () =>
                Effect.succeed(
                  makeManualOnlyProviderMaintenanceCapabilities({
                    provider: driver,
                    packageName: null,
                  }),
                ),
              getSnapshot: Effect.succeed(provider),
              refreshUsage: Ref.update(usageReads, (n) => n + 1),
              refresh: Effect.gen(function* () {
                yield* Ref.update(refreshCalls, (count) => count + 1);
                yield* Deferred.succeed(probeStarted, undefined);
                yield* Deferred.await(releaseProbe);
                return provider;
              }),
              streamChanges: Stream.empty,
              applyUsageLimits: () => Effect.void,
            },
            orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
            textGeneration: {} as ProviderInstance["textGeneration"],
          },
        ] satisfies ReadonlyArray<ProviderInstance>;
        const instanceRegistryLayer = Layer.succeed(
          ProviderInstanceRegistry.ProviderInstanceRegistry,
          {
            getInstance: (requestedId) =>
              Effect.succeed(instances.find((instance) => instance.instanceId === requestedId)),
            listInstances: Effect.succeed(instances),
            listUnavailable: Effect.succeed([]),
            streamChanges: Stream.empty,
            subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), PubSub.subscribe),
          },
        );
        const scope = yield* Scope.make();
        yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
        const runtimeServices = yield* Layer.build(
          ProviderRegistry.layer.pipe(
            Layer.provideMerge(instanceRegistryLayer),
            Layer.provideMerge(
              ServerConfig.layerTest(process.cwd(), {
                prefix: "t3-provider-registry-shared-refresh-",
              }),
            ),
            Layer.provideMerge(NodeServices.layer),
          ),
        ).pipe(Scope.provide(scope));

        yield* Effect.gen(function* () {
          const registry = yield* ProviderRegistry.ProviderRegistry;
          const first = yield* registry.refresh().pipe(Effect.forkChild);
          yield* Deferred.await(probeStarted);
          const second = yield* registry.refresh().pipe(Effect.forkChild);
          yield* Effect.yieldNow;
          assert.strictEqual(yield* Ref.get(refreshCalls), 1);
          yield* Deferred.succeed(releaseProbe, undefined);
          expect(yield* Fiber.join(first)).toEqual([expect.objectContaining(provider)]);
          expect(yield* Fiber.join(second)).toEqual([expect.objectContaining(provider)]);
          assert.strictEqual(yield* Ref.get(refreshCalls), 1);

          assert.strictEqual(yield* Ref.get(usageReads), 0);
          yield* registry.refresh(undefined, { freshUsage: true });
          assert.strictEqual(yield* Ref.get(usageReads), 1);
          assert.strictEqual(yield* Ref.get(refreshCalls), 2);
        }).pipe(Effect.provide(runtimeServices));
      }),
    );

    it.effect(
      "limitsOnly refresh skips non-limit providers and uses dedicated usage-limit probes",
      () =>
        Effect.gen(function* () {
          const acpDriver = ProviderDriverKind.make("acpRegistry");
          const acpId = ProviderInstanceId.make("acp-kimi");
          const grokDriver = ProviderDriverKind.make("grok");
          const grokId = ProviderInstanceId.make("grok");
          const codexDriver = ProviderDriverKind.make("codex");
          const codexId = ProviderInstanceId.make("codex");
          const acpProvider: ServerProvider = {
            instanceId: acpId,
            driver: acpDriver,
            status: "ready",
            enabled: true,
            installed: true,
            auth: { status: "authenticated" },
            checkedAt: "2026-06-10T00:00:00.000Z",
            version: "1.0.0",
            models: [],
            slashCommands: [],
            skills: [],
          };
          const grokProvider: ServerProvider = {
            ...acpProvider,
            instanceId: grokId,
            driver: grokDriver,
            usageLimits: { checkedAt: "2026-06-10T00:00:00.000Z", windows: [] },
          };
          const codexCheckedAt = DateTime.formatIso(
            DateTime.subtract(yield* DateTime.now, { minutes: 1 }),
          );
          const codexProvider: ServerProvider = {
            ...acpProvider,
            instanceId: codexId,
            driver: codexDriver,
            usageLimits: {
              checkedAt: codexCheckedAt,
              windows: [{ id: "five_hour", kind: "session", label: "Session", usedPercent: 10 }],
            },
          };
          const counts = {
            acpRefresh: 0,
            grokRefresh: 0,
            grokLimits: 0,
            codexRefresh: 0,
            codexBg: 0,
          };
          const instances: ReadonlyArray<ProviderInstance> = [
            {
              instanceId: acpId,
              driverKind: acpDriver,
              continuationIdentity: { driverKind: acpDriver, continuationKey: "acp:kimi" },
              displayName: undefined,
              enabled: true,
              snapshot: {
                resolveMaintenance: () =>
                  Effect.succeed(
                    makeManualOnlyProviderMaintenanceCapabilities({
                      provider: acpDriver,
                      packageName: null,
                    }),
                  ),
                getSnapshot: Effect.succeed(acpProvider),
                refresh: Effect.sync(() => {
                  counts.acpRefresh += 1;
                  return acpProvider;
                }),
                streamChanges: Stream.empty,
                applyUsageLimits: () => Effect.void,
              },
              orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
              textGeneration: {} as ProviderInstance["textGeneration"],
            },
            {
              instanceId: grokId,
              driverKind: grokDriver,
              continuationIdentity: { driverKind: grokDriver, continuationKey: "grok:default" },
              displayName: undefined,
              enabled: true,
              snapshot: {
                resolveMaintenance: () =>
                  Effect.succeed(
                    makeManualOnlyProviderMaintenanceCapabilities({
                      provider: grokDriver,
                      packageName: null,
                    }),
                  ),
                getSnapshot: Effect.succeed(grokProvider),
                refresh: Effect.sync(() => {
                  counts.grokRefresh += 1;
                  return grokProvider;
                }),
                refreshUsageLimits: Effect.sync(() => {
                  counts.grokLimits += 1;
                  return grokProvider;
                }),
                streamChanges: Stream.empty,
                applyUsageLimits: () => Effect.void,
              },
              orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
              textGeneration: {} as ProviderInstance["textGeneration"],
            },
            {
              instanceId: codexId,
              driverKind: codexDriver,
              continuationIdentity: { driverKind: codexDriver, continuationKey: "codex:default" },
              displayName: undefined,
              enabled: true,
              snapshot: {
                resolveMaintenance: () =>
                  Effect.succeed(
                    makeManualOnlyProviderMaintenanceCapabilities({
                      provider: codexDriver,
                      packageName: null,
                    }),
                  ),
                getSnapshot: Effect.succeed(codexProvider),
                refresh: Effect.sync(() => {
                  counts.codexRefresh += 1;
                  return codexProvider;
                }),
                refreshBackground: Effect.sync(() => {
                  counts.codexBg += 1;
                  return codexProvider;
                }),
                streamChanges: Stream.empty,
                applyUsageLimits: () => Effect.void,
              },
              orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
              textGeneration: {} as ProviderInstance["textGeneration"],
            },
          ];
          const instanceRegistryLayer = Layer.succeed(
            ProviderInstanceRegistry.ProviderInstanceRegistry,
            {
              getInstance: (requestedId) =>
                Effect.succeed(instances.find((instance) => instance.instanceId === requestedId)),
              listInstances: Effect.succeed(instances),
              listUnavailable: Effect.succeed([]),
              streamChanges: Stream.empty,
              subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), PubSub.subscribe),
            },
          );
          const scope = yield* Scope.make();
          yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
          const runtimeServices = yield* Layer.build(
            ProviderRegistry.layer.pipe(
              Layer.provideMerge(instanceRegistryLayer),
              Layer.provideMerge(
                ServerConfig.layerTest(process.cwd(), {
                  prefix: "t3-provider-registry-limits-only-",
                }),
              ),
              Layer.provideMerge(NodeServices.layer),
            ),
          ).pipe(Scope.provide(scope));

          yield* Effect.gen(function* () {
            const registry = yield* ProviderRegistry.ProviderRegistry;
            // Automatic limitsOnly: runs Grok's dedicated limits probe, skips non-limit ACP
            // and skips Codex whose limits were checked 1 minute ago (fresh).
            yield* registry.refresh(undefined, { limitsOnly: true });
            assert.deepStrictEqual(counts, {
              acpRefresh: 0,
              grokRefresh: 0,
              grokLimits: 1,
              codexRefresh: 0,
              codexBg: 0,
            });

            // Manual limitsOnly with freshUsage=true: still skips non-limit ACP, runs Grok
            // limits probe and probes Codex explicitly so the user gets fresh limits immediately.
            yield* registry.refresh(undefined, { limitsOnly: true, freshUsage: true });
            assert.deepStrictEqual(counts, {
              acpRefresh: 0,
              grokRefresh: 0,
              grokLimits: 2,
              codexRefresh: 1,
              codexBg: 0,
            });
          }).pipe(Effect.provide(runtimeServices));
        }),
    );

    it.effect("persists the merged snapshot when a live update has empty models", () =>
      Effect.gen(function* () {
        const cursorDriver = ProviderDriverKind.make("cursor");
        const cursorInstanceId = ProviderInstanceId.make("cursor");
        const initialProvider = {
          instanceId: cursorInstanceId,
          driver: cursorDriver,
          status: "ready",
          enabled: true,
          installed: true,
          auth: { status: "authenticated" },
          checkedAt: "2026-04-14T00:00:00.000Z",
          version: "2026.04.09-f2b0fcd",
          models: [
            {
              slug: "claude-opus-4-6",
              name: "Opus 4.6",
              isCustom: false,
              capabilities: createModelCapabilities({
                optionDescriptors: [
                  selectDescriptor("reasoning", "Reasoning", [
                    { id: "high", label: "High", isDefault: true },
                  ]),
                ],
              }),
            },
          ],
          slashCommands: [],
          skills: [],
        } as const satisfies ServerProvider;
        const refreshedProvider = {
          ...initialProvider,
          checkedAt: "2026-04-14T00:01:00.000Z",
          models: [],
        } satisfies ServerProvider;
        const changes = yield* PubSub.unbounded<ServerProvider>();
        const instance = {
          instanceId: cursorInstanceId,
          driverKind: cursorDriver,
          continuationIdentity: {
            driverKind: cursorDriver,
            continuationKey: "cursor:instance:cursor",
          },
          displayName: undefined,
          enabled: true,
          snapshot: {
            resolveMaintenance: () =>
              Effect.succeed(
                makeManualOnlyProviderMaintenanceCapabilities({
                  provider: cursorDriver,
                  packageName: null,
                }),
              ),
            getSnapshot: Effect.succeed(initialProvider),
            refresh: Effect.succeed(refreshedProvider),
            streamChanges: Stream.fromPubSub(changes),
            applyUsageLimits: () => Effect.void,
          },
          orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
          textGeneration: {} as ProviderInstance["textGeneration"],
        } satisfies ProviderInstance;
        const layerInstanceRegistry = Layer.succeed(
          ProviderInstanceRegistry.ProviderInstanceRegistry,
          {
            getInstance: (instanceId) =>
              Effect.succeed(instanceId === cursorInstanceId ? instance : undefined),
            listInstances: Effect.succeed([instance]),
            listUnavailable: Effect.succeed([]),
            streamChanges: Stream.empty,
            subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), (pubsub) =>
              PubSub.subscribe(pubsub),
            ),
          },
        );
        const scope = yield* Scope.make();
        yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
        const runtimeServices = yield* Layer.build(
          ProviderRegistry.layer.pipe(
            Layer.provideMerge(layerInstanceRegistry),
            Layer.provideMerge(
              ServerConfig.layerTest(process.cwd(), {
                prefix: "t3-provider-registry-merged-persist-",
              }),
            ),
            Layer.provideMerge(layerBackgroundPolicyAlwaysRun),
            Layer.provideMerge(NodeServices.layer),
          ),
        ).pipe(Scope.provide(scope));

        yield* Effect.gen(function* () {
          const registry = yield* ProviderRegistry.ProviderRegistry;
          const config = yield* ServerConfig.ServerConfig;
          const filePath = yield* resolveProviderStatusCachePath({
            cacheDir: config.providerStatusCacheDir,
            instanceId: cursorInstanceId,
          });

          assert.deepStrictEqual(
            (yield* registry.getProviders)[0]?.models,
            applyHarnessDefaults([initialProvider], { harnesses: {} })[0]?.models,
          );
          const persisted = yield* awaitPersistedProvider(registry, refreshedProvider.checkedAt);
          yield* PubSub.publish(changes, refreshedProvider);
          yield* Fiber.join(persisted);
          const cachedProvider = yield* readProviderStatusCache(filePath);

          assert.deepStrictEqual(
            cachedProvider,
            withBundledCompatibility({
              ...refreshedProvider,
              models: [...initialProvider.models],
            }),
          );
        }).pipe(Effect.provide(runtimeServices));
      }),
    );

    it.effect(
      "persists authoritative OpenCode removals without resurrecting them on a failed live refresh",
      () =>
        Effect.gen(function* () {
          const openCodeDriver = ProviderDriverKind.make("opencode");
          const openCodeInstanceId = ProviderInstanceId.make("opencode");
          const initialProvider = {
            instanceId: openCodeInstanceId,
            driver: openCodeDriver,
            status: "ready",
            enabled: true,
            installed: true,
            auth: { status: "authenticated" },
            checkedAt: "2026-07-17T00:00:00.000Z",
            version: "1.0.0",
            models: [
              {
                slug: "github/gpt-5",
                name: "GPT-5",
                subProvider: "GitHub",
                isCustom: false,
                capabilities: null,
              },
              {
                slug: "removed-plugin/model",
                name: "Removed Plugin Model",
                subProvider: "Removed Plugin",
                isCustom: false,
                capabilities: null,
              },
            ],
            slashCommands: [],
            skills: [],
          } as const satisfies ServerProvider;
          const authoritativeProvider = {
            ...initialProvider,
            checkedAt: "2026-07-17T00:01:00.000Z",
            models: [initialProvider.models[0]!],
          } satisfies ServerProvider;
          const failedProvider = {
            ...authoritativeProvider,
            status: "error",
            auth: { status: "unknown" },
            checkedAt: "2026-07-17T00:02:00.000Z",
            models: [],
            message: "Failed to refresh OpenCode models.",
          } satisfies ServerProvider;
          const changes = yield* PubSub.unbounded<ServerProvider>();
          const instance = {
            instanceId: openCodeInstanceId,
            driverKind: openCodeDriver,
            continuationIdentity: {
              driverKind: openCodeDriver,
              continuationKey: "opencode:instance:opencode",
            },
            displayName: undefined,
            enabled: true,
            snapshot: {
              resolveMaintenance: () =>
                Effect.succeed(
                  makeManualOnlyProviderMaintenanceCapabilities({
                    provider: openCodeDriver,
                    packageName: null,
                  }),
                ),
              getSnapshot: Effect.succeed(initialProvider),
              refresh: Effect.succeed(authoritativeProvider),
              streamChanges: Stream.fromPubSub(changes),
              applyUsageLimits: () => Effect.void,
            },
            orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
            textGeneration: {} as ProviderInstance["textGeneration"],
          } satisfies ProviderInstance;
          const layerInstanceRegistry = Layer.succeed(
            ProviderInstanceRegistry.ProviderInstanceRegistry,
            {
              getInstance: (instanceId) =>
                Effect.succeed(instanceId === openCodeInstanceId ? instance : undefined),
              listInstances: Effect.succeed([instance]),
              listUnavailable: Effect.succeed([]),
              streamChanges: Stream.empty,
              subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), (pubsub) =>
                PubSub.subscribe(pubsub),
              ),
            },
          );
          const scope = yield* Scope.make();
          yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
          const runtimeServices = yield* Layer.build(
            ProviderRegistry.layer.pipe(
              Layer.provideMerge(layerInstanceRegistry),
              Layer.provideMerge(
                ServerConfig.layerTest(process.cwd(), {
                  prefix: "t3-provider-registry-opencode-authoritative-persist-",
                }),
              ),
              Layer.provideMerge(NodeServices.layer),
            ),
          ).pipe(Scope.provide(scope));

          yield* Effect.gen(function* () {
            const registry = yield* ProviderRegistry.ProviderRegistry;
            const config = yield* ServerConfig.ServerConfig;
            const filePath = yield* resolveProviderStatusCachePath({
              cacheDir: config.providerStatusCacheDir,
              instanceId: openCodeInstanceId,
            });

            const authoritativePersisted = yield* awaitPersistedProvider(
              registry,
              authoritativeProvider.checkedAt,
            );
            yield* PubSub.publish(changes, authoritativeProvider);
            yield* Fiber.join(authoritativePersisted);
            let cachedProvider = yield* readProviderStatusCache(filePath);

            assert.deepStrictEqual(cachedProvider?.models, [authoritativeProvider.models[0]!]);

            const failedPersisted = yield* awaitPersistedProvider(
              registry,
              failedProvider.checkedAt,
            );
            yield* PubSub.publish(changes, failedProvider);
            yield* Fiber.join(failedPersisted);
            cachedProvider = yield* readProviderStatusCache(filePath);

            assert.deepStrictEqual(cachedProvider?.models, [authoritativeProvider.models[0]!]);
            assert.deepStrictEqual((yield* registry.getProviders)[0]?.models, [
              authoritativeProvider.models[0]!,
            ]);
          }).pipe(Effect.provide(runtimeServices));
        }),
    );

    it.effect("returns the cached provider list when a manual refresh fails", () =>
      Effect.gen(function* () {
        const codexDriver = ProviderDriverKind.make("codex");
        const codexInstanceId = ProviderInstanceId.make("codex");
        const cachedProvider = {
          instanceId: codexInstanceId,
          driver: codexDriver,
          status: "ready",
          enabled: true,
          installed: true,
          auth: { status: "authenticated" },
          checkedAt: "2026-04-29T10:00:00.000Z",
          version: "1.0.0",
          models: [],
          slashCommands: [],
          skills: [],
        } as const satisfies ServerProvider;
        const instance = {
          instanceId: codexInstanceId,
          driverKind: codexDriver,
          continuationIdentity: {
            driverKind: codexDriver,
            continuationKey: "codex:instance:codex",
          },
          displayName: undefined,
          enabled: true,
          snapshot: {
            resolveMaintenance: () =>
              Effect.succeed(
                makeManualOnlyProviderMaintenanceCapabilities({
                  provider: codexDriver,
                  packageName: null,
                }),
              ),
            getSnapshot: Effect.succeed(cachedProvider),
            refresh: Effect.die(new Error("simulated refresh failure")),
            streamChanges: Stream.empty,
            applyUsageLimits: () => Effect.void,
          },
          orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
          textGeneration: {} as ProviderInstance["textGeneration"],
        } satisfies ProviderInstance;
        const layerInstanceRegistry = Layer.succeed(
          ProviderInstanceRegistry.ProviderInstanceRegistry,
          {
            getInstance: (instanceId) =>
              Effect.succeed(instanceId === codexInstanceId ? instance : undefined),
            listInstances: Effect.succeed([instance]),
            listUnavailable: Effect.succeed([]),
            streamChanges: Stream.empty,
            subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), (pubsub) =>
              PubSub.subscribe(pubsub),
            ),
          },
        );
        const scope = yield* Scope.make();
        yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
        const runtimeServices = yield* Layer.build(
          ProviderRegistry.layer.pipe(
            Layer.provideMerge(layerInstanceRegistry),
            Layer.provideMerge(
              ServerConfig.layerTest(process.cwd(), {
                prefix: "t3-provider-registry-refresh-failure-",
              }),
            ),
            Layer.provideMerge(layerBackgroundPolicyAlwaysRun),
            Layer.provideMerge(NodeServices.layer),
          ),
        ).pipe(Scope.provide(scope));

        yield* Effect.gen(function* () {
          const registry = yield* ProviderRegistry.ProviderRegistry;

          assert.deepStrictEqual(yield* registry.getProviders, [
            withBundledCompatibility(cachedProvider),
          ]);
          assert.deepStrictEqual(yield* registry.refresh(codexDriver), [
            withBundledCompatibility(cachedProvider),
          ]);
          assert.deepStrictEqual(yield* registry.refreshInstance(codexInstanceId), [
            withBundledCompatibility(cachedProvider),
          ]);
        }).pipe(Effect.provide(runtimeServices));
      }),
    );

    it.effect("shows a failed run on the provider until a run completes, never on disk", () =>
      Effect.gen(function* () {
        const codexDriver = ProviderDriverKind.make("codex");
        const codexInstanceId = ProviderInstanceId.make("codex");
        const cachedProvider = {
          instanceId: codexInstanceId,
          driver: codexDriver,
          status: "ready",
          enabled: true,
          installed: true,
          auth: { status: "authenticated" },
          checkedAt: "2026-04-29T10:00:00.000Z",
          version: "1.0.0",
          models: [],
          slashCommands: [],
          skills: [],
        } as const satisfies ServerProvider;
        const liveSnapshot = yield* Ref.make<ServerProvider>(cachedProvider);
        const instance = {
          instanceId: codexInstanceId,
          driverKind: codexDriver,
          continuationIdentity: {
            driverKind: codexDriver,
            continuationKey: "codex:instance:codex",
          },
          displayName: undefined,
          enabled: true,
          snapshot: {
            resolveMaintenance: () =>
              Effect.succeed(
                makeManualOnlyProviderMaintenanceCapabilities({
                  provider: codexDriver,
                  packageName: null,
                }),
              ),
            getSnapshot: Ref.get(liveSnapshot),
            refresh: Ref.get(liveSnapshot),
            streamChanges: Stream.empty,
            applyUsageLimits: () => Effect.void,
          },
          orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
          textGeneration: {} as ProviderInstance["textGeneration"],
        } satisfies ProviderInstance;
        const layerInstanceRegistry = Layer.succeed(
          ProviderInstanceRegistry.ProviderInstanceRegistry,
          {
            getInstance: (instanceId) =>
              Effect.succeed(instanceId === codexInstanceId ? instance : undefined),
            listInstances: Effect.succeed([instance]),
            listUnavailable: Effect.succeed([]),
            streamChanges: Stream.empty,
            subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), (pubsub) =>
              PubSub.subscribe(pubsub),
            ),
          },
        );
        const scope = yield* Scope.make();
        yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
        const runtimeServices = yield* Layer.build(
          ProviderRegistry.layer.pipe(
            Layer.provideMerge(layerInstanceRegistry),
            Layer.provideMerge(
              ServerConfig.layerTest(process.cwd(), {
                prefix: "t3-provider-registry-recent-failure-",
              }),
            ),
            Layer.provideMerge(layerBackgroundPolicyAlwaysRun),
            Layer.provideMerge(NodeServices.layer),
          ),
        ).pipe(Scope.provide(scope));

        yield* Effect.gen(function* () {
          const registry = yield* ProviderRegistry.ProviderRegistry;
          const failure = {
            kind: "usage_limit",
            modelIds: ["gpt-6.1-sol"],
            message: "You've hit your limit.",
            occurredAt: "2026-04-29T10:05:00.000Z",
            resetAt: "2999-01-01T00:00:00.000Z",
          } as const;

          const temporary = { ...failure, resetIsRecheck: true as const };
          yield* registry.setProviderRecentFailure({
            instanceId: codexInstanceId,
            failure: temporary,
          });
          assert.deepStrictEqual((yield* registry.getProviders)[0]?.recentFailure, temporary);

          yield* registry.setProviderRecentFailure({ instanceId: codexInstanceId, failure });
          assert.deepStrictEqual((yield* registry.getProviders)[0]?.recentFailure, failure);
          // A probe refresh keeps it: probes know nothing about runs.
          yield* registry.refreshInstance(codexInstanceId);
          assert.deepStrictEqual((yield* registry.getProviders)[0]?.recentFailure, failure);

          // Nor does a busy provider say that the limit is over, or a model the plan lacks that
          // the others may run again.
          const busy = {
            kind: "provider_error",
            message: "Overloaded.",
            occurredAt: "2026-04-29T10:06:00.000Z",
            resetAt: "2999-01-01T00:00:00.000Z",
          } as const;
          yield* registry.setProviderRecentFailure({ instanceId: codexInstanceId, failure: busy });
          assert.deepStrictEqual((yield* registry.getProviders)[0]?.recentFailure, failure);
          const { modelIds, ...wholeAccount } = failure;
          yield* registry.setProviderRecentFailure({
            instanceId: codexInstanceId,
            failure: wholeAccount,
          });
          yield* registry.setProviderRecentFailure({
            instanceId: codexInstanceId,
            failure: { ...busy, kind: "subscription_error", onlyModels: modelIds },
          });
          assert.deepStrictEqual((yield* registry.getProviders)[0]?.recentFailure, wholeAccount);

          // An account that answers with a limit is signed in.
          yield* registry.setProviderRecentFailure({ instanceId: codexInstanceId, failure: null });
          yield* registry.setProviderRecentFailure({
            instanceId: codexInstanceId,
            failure: { ...busy, kind: "authentication_error" },
          });
          yield* registry.setProviderRecentFailure({ instanceId: codexInstanceId, failure });
          assert.deepStrictEqual((yield* registry.getProviders)[0]?.recentFailure, failure);

          yield* registry.setProviderRecentFailure({ instanceId: codexInstanceId, failure: null });
          assert.strictEqual((yield* registry.getProviders)[0]?.recentFailure, undefined);

          // Recent use rides on the snapshot through probes, and only a move big enough to
          // reorder plans republishes it.
          yield* registry.setProviderRecentUse(new Map([[codexInstanceId, 12]]));
          assert.strictEqual((yield* registry.getProviders)[0]?.recentUse, 12);
          yield* registry.setProviderRecentUse(new Map([[codexInstanceId, 11.5]]));
          assert.strictEqual((yield* registry.getProviders)[0]?.recentUse, 12);
          yield* registry.refreshInstance(codexInstanceId);
          assert.strictEqual((yield* registry.getProviders)[0]?.recentUse, 12);
          yield* registry.setProviderRecentUse(new Map([[codexInstanceId, 9]]));
          assert.strictEqual((yield* registry.getProviders)[0]?.recentUse, 9);
          yield* registry.setProviderRecentUse(new Map());
          assert.isUndefined((yield* registry.getProviders)[0]?.recentUse);

          // So does what runs on the account, which changes far more often.
          const load = (running: number) => ({ running, windows: [] });
          yield* registry.setProviderAccountLoads(new Map([[codexInstanceId, load(20)]]));
          assert.deepStrictEqual((yield* registry.getProviders)[0]?.accountLoad, load(20));
          const publishedAt = yield* registry.getProviders;
          yield* registry.setProviderAccountLoads(new Map([[codexInstanceId, load(22)]]));
          assert.strictEqual(yield* registry.getProviders, publishedAt);
          yield* registry.refreshInstance(codexInstanceId);
          assert.deepStrictEqual((yield* registry.getProviders)[0]?.accountLoad, load(20));
          yield* registry.setProviderAccountLoads(new Map());
          assert.isUndefined((yield* registry.getProviders)[0]?.accountLoad);

          // A limit whose reset has passed is not shown.
          yield* TestClock.setTime(Date.parse("2026-11-03T00:00:00.000Z"));
          yield* registry.setProviderRecentFailure({
            instanceId: codexInstanceId,
            failure: { ...failure, resetAt: "2026-11-02T00:00:00.000Z" },
          });
          assert.strictEqual((yield* registry.getProviders)[0]?.recentFailure, undefined);
          const budget = {
            kind: "billing_error",
            outOfCredit: true,
            message: "Budget exhausted.",
            occurredAt: "2026-11-03T00:00:00.000Z",
          } as const;
          // Set before a write that persists the snapshot: the cache still leaves it out, since
          // use is read from the run history again after a restart.
          yield* registry.setProviderRecentUse(new Map([[codexInstanceId, 5]]));
          yield* registry.setProviderAccountLoads(new Map([[codexInstanceId, load(5)]]));
          yield* registry.setProviderRecentFailure({
            instanceId: codexInstanceId,
            failure: budget,
          });
          const cacheFile = yield* resolveProviderStatusCachePath({
            cacheDir: (yield* ServerConfig.ServerConfig).providerStatusCacheDir,
            instanceId: codexInstanceId,
          });
          const cached = yield* readProviderStatusCache(cacheFile);
          assert.deepEqual(cached?.recentFailure, budget);
          assert.isUndefined(cached?.recentUse);
          assert.isUndefined(cached?.accountLoad);
          yield* registry.setProviderRecentFailure({ instanceId: codexInstanceId, failure });
          yield* registry.setProviderRecentFailure({
            instanceId: codexInstanceId,
            failure: null,
            preserveOutOfCredit: true,
          });
          assert.deepEqual((yield* registry.getProviders)[0]?.recentFailure, budget);
          // A new service reads the same cache with no process-local health state.
          yield* Effect.gen(function* () {
            const restarted = yield* ProviderRegistry.ProviderRegistry;
            assert.deepEqual((yield* restarted.getProviders)[0]?.recentFailure, budget);
            yield* restarted.refreshInstance(codexInstanceId, { clearOutOfCredit: true });
            assert.isUndefined((yield* restarted.getProviders)[0]?.recentFailure);
          }).pipe(Effect.provide(ProviderRegistry.layer));
          yield* Effect.gen(function* () {
            const restarted = yield* ProviderRegistry.ProviderRegistry;
            assert.isUndefined((yield* restarted.getProviders)[0]?.recentFailure);
          }).pipe(Effect.provide(ProviderRegistry.layer));
          // A genuine successful response clears the original registry and disk too.
          yield* registry.setProviderRecentFailure({ instanceId: codexInstanceId, failure: null });
          assert.isUndefined((yield* registry.getProviders)[0]?.recentFailure);
          yield* registry.setProviderRecentFailure({
            instanceId: codexInstanceId,
            failure: budget,
          });
          const limits = {
            checkedAt: "2026-11-03T00:01:00.000Z",
            windows: [{ id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 0 }],
          } as const;
          // An old reading or an unavailable probe is not evidence of recovery.
          yield* Ref.set(liveSnapshot, {
            ...cachedProvider,
            usageLimits: { ...limits, checkedAt: "2026-11-02T00:00:00.000Z" },
          });
          yield* registry.refreshInstance(codexInstanceId);
          assert.deepEqual((yield* registry.getProviders)[0]?.recentFailure, budget);
          yield* Ref.set(liveSnapshot, { ...cachedProvider, usageLimits: limits });
          yield* registry.refreshInstance(codexInstanceId);
          assert.isUndefined((yield* registry.getProviders)[0]?.recentFailure);
          yield* Effect.gen(function* () {
            const restarted = yield* ProviderRegistry.ProviderRegistry;
            assert.isUndefined((yield* restarted.getProviders)[0]?.recentFailure);
          }).pipe(Effect.provide(ProviderRegistry.layer));
          // A run that ended signed out is remembered the same way: past the
          // time another try is fair (the clock is an hour beyond it), through a
          // status check and a restart, until it is cleared or a run works. The
          // status check here read limits before the sign-out, so it proves nothing.
          yield* Ref.set(liveSnapshot, {
            ...cachedProvider,
            usageLimits: { ...limits, checkedAt: "2026-11-02T21:00:00.000Z" },
          });
          yield* registry.refreshInstance(codexInstanceId);
          const signedOut = {
            kind: "authentication_error",
            message: "Signed out. Sign in again.",
            occurredAt: "2026-11-02T22:00:00.000Z",
            resetAt: "2026-11-02T23:00:00.000Z",
          } as const;
          yield* registry.setProviderRecentFailure({
            instanceId: codexInstanceId,
            failure: signedOut,
          });
          assert.deepEqual((yield* registry.getProviders)[0]?.recentFailure, signedOut);
          yield* registry.refreshInstance(codexInstanceId);
          assert.deepEqual((yield* registry.getProviders)[0]?.recentFailure, signedOut);
          yield* Effect.gen(function* () {
            const restarted = yield* ProviderRegistry.ProviderRegistry;
            assert.deepEqual((yield* restarted.getProviders)[0]?.recentFailure, signedOut);
            yield* restarted.refreshInstance(codexInstanceId, { clearOutOfCredit: true });
            assert.isUndefined((yield* restarted.getProviders)[0]?.recentFailure);
          }).pipe(Effect.provide(ProviderRegistry.layer));
          yield* Effect.gen(function* () {
            const restarted = yield* ProviderRegistry.ProviderRegistry;
            assert.isUndefined((yield* restarted.getProviders)[0]?.recentFailure);
          }).pipe(Effect.provide(ProviderRegistry.layer));
        }).pipe(Effect.provide(runtimeServices));
      }),
    );

    it.effect(
      "holds a sign-in failure its next limits read confirms, until a read works again",
      () =>
        Effect.gen(function* () {
          const claudeDriver = ProviderDriverKind.make("claudeAgent");
          const workAccount = ProviderInstanceId.make("claudeAgent_work");
          const readable = (checkedAt: string) => ({
            checkedAt,
            windows: [
              { id: "seven_day", kind: "weekly", label: "Weekly", usedPercent: 40 },
            ] as const,
          });
          const probed = {
            instanceId: workAccount,
            driver: claudeDriver,
            displayName: "Work",
            status: "ready",
            enabled: true,
            installed: true,
            auth: { status: "authenticated" },
            checkedAt: "2026-11-22T10:00:00.000Z",
            version: "2.1.330",
            models: [],
            slashCommands: [],
            skills: [],
            usageLimits: readable("2026-11-22T10:00:00.000Z"),
          } as const satisfies ServerProvider;
          const liveSnapshot = yield* Ref.make<ServerProvider>(probed);
          const invalidations = yield* Ref.make(0);
          const instance = {
            instanceId: workAccount,
            driverKind: claudeDriver,
            continuationIdentity: {
              driverKind: claudeDriver,
              continuationKey: "claude:home:/Users/me/.claude-work",
            },
            displayName: "Work",
            enabled: true,
            signInCommand: "CLAUDE_CONFIG_DIR=/Users/me/.claude-work claude auth login",
            invalidateCaches: Ref.update(invalidations, (count) => count + 1),
            snapshot: {
              resolveMaintenance: () =>
                Effect.succeed(
                  makeManualOnlyProviderMaintenanceCapabilities({
                    provider: claudeDriver,
                    packageName: null,
                  }),
                ),
              getSnapshot: Ref.get(liveSnapshot),
              refresh: Ref.get(liveSnapshot),
              streamChanges: Stream.empty,
              applyUsageLimits: () => Effect.void,
            },
            orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
            textGeneration: {} as ProviderInstance["textGeneration"],
          } satisfies ProviderInstance;
          const layerInstanceRegistry = Layer.succeed(
            ProviderInstanceRegistry.ProviderInstanceRegistry,
            {
              getInstance: (instanceId) =>
                Effect.succeed(instanceId === workAccount ? instance : undefined),
              listInstances: Effect.succeed([instance]),
              listUnavailable: Effect.succeed([]),
              streamChanges: Stream.empty,
              subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), (pubsub) =>
                PubSub.subscribe(pubsub),
              ),
            },
          );
          const scope = yield* Scope.make();
          yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
          const runtimeServices = yield* Layer.build(
            ProviderRegistry.layer.pipe(
              Layer.provideMerge(layerInstanceRegistry),
              Layer.provideMerge(
                ServerConfig.layerTest(process.cwd(), {
                  prefix: "t3-provider-registry-sign-in-",
                }),
              ),
              Layer.provideMerge(layerBackgroundPolicyAlwaysRun),
              Layer.provideMerge(NodeServices.layer),
            ),
          ).pipe(Scope.provide(scope));

          yield* Effect.gen(function* () {
            const registry = yield* ProviderRegistry.ProviderRegistry;
            // The read the registry starts once a run fails, published after the failure.
            const published = (matches: (provider: ServerProvider) => boolean) =>
              registry.streamChanges.pipe(
                Stream.filter((providers) => providers.some(matches)),
                Stream.take(1),
                Stream.runDrain,
                Effect.forkScoped,
              );
            const failure = {
              kind: "authentication_error",
              message: "Signed out. Sign in again.",
              occurredAt: "2026-11-22T19:57:50.479Z",
              resetAt: "2026-11-22T20:57:50.479Z",
            } as const;

            // Claude cannot read the limits either: the account is signed out until shown otherwise.
            yield* Ref.set(liveSnapshot, {
              ...probed,
              checkedAt: "2026-11-22T19:57:55.000Z",
              usageLimits: {
                checkedAt: "2026-11-22T19:57:55.000Z",
                windows: [],
                unavailable: { reason: "probeFailed" },
              },
            });
            const confirmed = yield* published(
              (provider) =>
                provider.recentFailure?.kind === "authentication_error" &&
                provider.recentFailure.resetAt === undefined,
            );
            yield* registry.setProviderRecentFailure({ instanceId: workAccount, failure });
            yield* Fiber.join(confirmed);
            const signedOut = {
              kind: "authentication_error",
              message:
                "Signed out. Sign in again with `CLAUDE_CONFIG_DIR=/Users/me/.claude-work claude auth login`.",
              occurredAt: failure.occurredAt,
            } as const;
            assert.deepEqual((yield* registry.getProviders)[0]?.recentFailure, signedOut);
            // The read was fresh, not a probe cached from before the failure.
            assert.strictEqual(yield* Ref.get(invalidations), 1);
            // Another failure while it stands starts no second read.
            yield* registry.setProviderRecentFailure({
              instanceId: workAccount,
              failure: { ...failure, occurredAt: "2026-11-22T19:58:30.000Z" },
            });
            assert.strictEqual(yield* Ref.get(invalidations), 1);
            assert.deepEqual((yield* registry.getProviders)[0]?.recentFailure, signedOut);

            // Signed in again: the next read works and the failure is gone.
            yield* Ref.set(liveSnapshot, {
              ...probed,
              usageLimits: readable("2026-11-22T20:03:00.000Z"),
            });
            yield* registry.refreshInstance(workAccount);
            assert.isUndefined((yield* registry.getProviders)[0]?.recentFailure);

            // A check that read no limits settles nothing; the next failed run checks again.
            const { usageLimits: _none, ...unread } = probed;
            yield* Ref.set(liveSnapshot, { ...unread, checkedAt: "2026-11-22T20:30:05.000Z" });
            const checked = yield* published(
              (provider) => provider.checkedAt === "2026-11-22T20:30:05.000Z",
            );
            const unsettled = { ...failure, occurredAt: "2026-11-22T20:30:00.000Z" };
            yield* registry.setProviderRecentFailure({
              instanceId: workAccount,
              failure: unsettled,
            });
            yield* Fiber.join(checked);
            assert.strictEqual(yield* Ref.get(invalidations), 2);
            assert.strictEqual(
              (yield* registry.getProviders)[0]?.recentFailure?.resetAt,
              unsettled.resetAt,
            );
            yield* Ref.set(liveSnapshot, {
              ...probed,
              checkedAt: "2026-11-22T20:40:05.000Z",
              usageLimits: {
                checkedAt: "2026-11-22T20:40:05.000Z",
                windows: [],
                unavailable: { reason: "probeFailed" },
              },
            });
            const reconfirmed = yield* published(
              (provider) =>
                provider.recentFailure?.occurredAt === "2026-11-22T20:40:00.000Z" &&
                provider.recentFailure.resetAt === undefined,
            );
            yield* registry.setProviderRecentFailure({
              instanceId: workAccount,
              failure: { ...failure, occurredAt: "2026-11-22T20:40:00.000Z" },
            });
            yield* Fiber.join(reconfirmed);
            assert.strictEqual(yield* Ref.get(invalidations), 3);
            yield* Ref.set(liveSnapshot, {
              ...probed,
              usageLimits: readable("2026-11-22T20:50:00.000Z"),
            });
            yield* registry.refreshInstance(workAccount);
            assert.isUndefined((yield* registry.getProviders)[0]?.recentFailure);

            // A failure the fresh read disproves does not stand.
            yield* Ref.set(liveSnapshot, {
              ...probed,
              usageLimits: readable("2026-11-22T21:00:05.000Z"),
            });
            const disproved = yield* published(
              (provider) =>
                provider.instanceId === workAccount &&
                provider.usageLimits?.checkedAt === "2026-11-22T21:00:05.000Z",
            );
            yield* registry.setProviderRecentFailure({
              instanceId: workAccount,
              failure: { ...failure, occurredAt: "2026-11-22T21:00:00.000Z" },
            });
            yield* Fiber.join(disproved);
            assert.isUndefined((yield* registry.getProviders)[0]?.recentFailure);
            assert.strictEqual(yield* Ref.get(invalidations), 4);

            // Another key helps a refused one: the sign-in command would not.
            const refused = {
              ...failure,
              keyRefused: true,
              message: "API key refused. Replace it.",
              occurredAt: "2026-11-22T21:10:00.000Z",
            };
            yield* registry.setProviderRecentFailure({ instanceId: workAccount, failure: refused });
            assert.strictEqual(
              (yield* registry.getProviders)[0]?.recentFailure?.message,
              refused.message,
            );
          }).pipe(Effect.provide(runtimeServices));
        }),
    );

    it.effect("drops a failure once another account or a new sign-in takes its place", () =>
      Effect.gen(function* () {
        const driver = ProviderDriverKind.make("cursor");
        const instanceId = ProviderInstanceId.make("cursor");
        const signedIn = (email: string, minute: string) =>
          ({
            instanceId,
            driver,
            status: "ready",
            enabled: true,
            installed: true,
            auth: { status: "authenticated", email },
            checkedAt: `2026-11-22T10:${minute}:00.000Z`,
            version: "1.0.0",
            models: [],
            slashCommands: [],
            skills: [],
          }) as const satisfies ServerProvider;
        const signedOut = (minute: string) =>
          ({
            ...signedIn("", minute),
            status: "error",
            auth: { status: "unauthenticated" },
          }) as const satisfies ServerProvider;
        const liveSnapshot = yield* Ref.make<ServerProvider>(signedIn("first@example.com", "00"));
        const instance = {
          instanceId,
          driverKind: driver,
          continuationIdentity: { driverKind: driver, continuationKey: "cursor:instance:cursor" },
          displayName: undefined,
          enabled: true,
          snapshot: {
            resolveMaintenance: () =>
              Effect.succeed(
                makeManualOnlyProviderMaintenanceCapabilities({
                  provider: driver,
                  packageName: null,
                }),
              ),
            getSnapshot: Ref.get(liveSnapshot),
            refresh: Ref.get(liveSnapshot),
            streamChanges: Stream.empty,
            applyUsageLimits: () => Effect.void,
          },
          orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
          textGeneration: {} as ProviderInstance["textGeneration"],
        } satisfies ProviderInstance;
        const layerInstanceRegistry = Layer.succeed(
          ProviderInstanceRegistry.ProviderInstanceRegistry,
          {
            getInstance: (id) => Effect.succeed(id === instanceId ? instance : undefined),
            listInstances: Effect.succeed([instance]),
            listUnavailable: Effect.succeed([]),
            streamChanges: Stream.empty,
            subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), (pubsub) =>
              PubSub.subscribe(pubsub),
            ),
          },
        );
        const scope = yield* Scope.make();
        yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
        const runtimeServices = yield* Layer.build(
          ProviderRegistry.layer.pipe(
            Layer.provideMerge(layerInstanceRegistry),
            Layer.provideMerge(
              ServerConfig.layerTest(process.cwd(), { prefix: "t3-provider-registry-account-" }),
            ),
            Layer.provideMerge(layerBackgroundPolicyAlwaysRun),
            Layer.provideMerge(NodeServices.layer),
          ),
        ).pipe(Scope.provide(scope));

        yield* Effect.gen(function* () {
          const registry = yield* ProviderRegistry.ProviderRegistry;
          const failureNow = registry.getProviders.pipe(
            Effect.map((providers) => providers[0]?.recentFailure),
          );
          const check = (snapshot: ServerProvider) =>
            Ref.set(liveSnapshot, snapshot).pipe(
              Effect.andThen(registry.refreshInstance(instanceId)),
              Effect.andThen(failureNow),
            );
          const limit = {
            kind: "usage_limit",
            message: "You've hit your limit.",
            occurredAt: "2026-11-22T10:05:00.000Z",
            resetAt: "2999-01-01T00:00:00.000Z",
          } as const;

          // The same account keeps its limit, also through a sign-out and back.
          yield* registry.refreshInstance(instanceId);
          yield* registry.setProviderRecentFailure({ instanceId, failure: limit });
          assert.deepEqual(yield* check(signedIn("first@example.com", "10")), limit);
          assert.deepEqual(yield* check(signedOut("11")), limit);
          assert.deepEqual(yield* check(signedIn("first@example.com", "12")), limit);
          // Another account signed in on the same card: the old one's limit is not its own.
          assert.deepEqual(yield* check(signedOut("13")), limit);
          assert.isUndefined(yield* check(signedIn("second@example.com", "14")));

          // A program without a limits reading: a check that finds nobody, then somebody again.
          const authentication = {
            kind: "authentication_error",
            message: "Signed out. Sign in again.",
            occurredAt: "2026-11-22T10:20:00.000Z",
            resetAt: "2026-11-22T11:20:00.000Z",
          } as const;
          yield* registry.setProviderRecentFailure({ instanceId, failure: authentication });
          assert.deepEqual(yield* check(signedIn("second@example.com", "21")), authentication);
          assert.deepEqual(yield* check(signedOut("22")), authentication);
          assert.isUndefined(yield* check(signedIn("second@example.com", "23")));
        }).pipe(Effect.provide(runtimeServices));
      }),
    );

    it.effect(
      "files a model the provider said is gone as legacy, across restarts, for a week",
      () =>
        Effect.gen(function* () {
          const codexDriver = ProviderDriverKind.make("codex");
          const codexInstanceId = ProviderInstanceId.make("codex");
          const model = (slug: string) => ({
            slug,
            name: slug,
            isCustom: false,
            capabilities: null,
          });
          const cachedProvider = {
            instanceId: codexInstanceId,
            driver: codexDriver,
            status: "ready",
            enabled: true,
            installed: true,
            auth: { status: "authenticated" },
            checkedAt: "2026-04-29T10:00:00.000Z",
            version: "1.0.0",
            models: [model("gpt-6.1-sol"), model("gpt-6-sol")],
            slashCommands: [],
            skills: [],
          } as const satisfies ServerProvider;
          const instance = {
            instanceId: codexInstanceId,
            driverKind: codexDriver,
            continuationIdentity: {
              driverKind: codexDriver,
              continuationKey: "codex:instance:codex",
            },
            displayName: undefined,
            enabled: true,
            snapshot: {
              resolveMaintenance: () =>
                Effect.succeed(
                  makeManualOnlyProviderMaintenanceCapabilities({
                    provider: codexDriver,
                    packageName: null,
                  }),
                ),
              getSnapshot: Effect.succeed(cachedProvider),
              refresh: Effect.succeed(cachedProvider),
              streamChanges: Stream.empty,
              applyUsageLimits: () => Effect.void,
            },
            orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
            textGeneration: {} as ProviderInstance["textGeneration"],
          } satisfies ProviderInstance;
          const layerInstanceRegistry = Layer.succeed(
            ProviderInstanceRegistry.ProviderInstanceRegistry,
            {
              getInstance: (instanceId) =>
                Effect.succeed(instanceId === codexInstanceId ? instance : undefined),
              listInstances: Effect.succeed([instance]),
              listUnavailable: Effect.succeed([]),
              streamChanges: Stream.empty,
              subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), (pubsub) =>
                PubSub.subscribe(pubsub),
              ),
            },
          );
          const scope = yield* Scope.make();
          yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
          const runtimeServices = yield* Layer.build(
            ProviderRegistry.layer.pipe(
              Layer.provideMerge(layerInstanceRegistry),
              Layer.provideMerge(
                ServerConfig.layerTest(process.cwd(), {
                  prefix: "t3-provider-registry-unavailable-model-",
                }),
              ),
              Layer.provideMerge(layerBackgroundPolicyAlwaysRun),
              Layer.provideMerge(NodeServices.layer),
            ),
          ).pipe(Scope.provide(scope));

          yield* Effect.gen(function* () {
            const registry = yield* ProviderRegistry.ProviderRegistry;
            const models = (providers: ReadonlyArray<ServerProvider>) =>
              providers[0]!.models.map((entry) => ({
                slug: entry.slug,
                isLegacy: entry.isLegacy === true,
                reason: entry.unavailableReason,
              }));
            const reason = "Model gpt-6.1-sol has been deprecated.";
            yield* TestClock.setTime(Date.parse("2026-11-03T00:00:00.000Z"));
            yield* registry.setModelUnavailable({
              instanceId: codexInstanceId,
              model: "gpt-6.1-sol",
              reason,
            });
            // A gone release no longer retires the one before it.
            const gone = [
              { slug: "gpt-6.1-sol", isLegacy: true, reason },
              { slug: "gpt-6-sol", isLegacy: false, reason: undefined },
            ];
            const listed = yield* registry.getProviders;
            assert.deepEqual(models(listed), gone);
            // Asked again with nothing changed, it is the same list, not one made anew.
            assert.strictEqual(yield* registry.getProviders, listed);
            yield* Effect.gen(function* () {
              const restarted = yield* ProviderRegistry.ProviderRegistry;
              assert.deepEqual(models(yield* restarted.getProviders), gone);
              // After a week it is offered again.
              yield* TestClock.adjust("7 days");
              assert.isFalse(models(yield* restarted.getProviders)[0]!.isLegacy);
            }).pipe(Effect.provide(ProviderRegistry.layer));
            // A completed run on it clears it early, on disk too.
            yield* TestClock.setTime(Date.parse("2026-11-03T00:00:00.000Z"));
            yield* registry.setModelUnavailable({
              instanceId: codexInstanceId,
              model: "gpt-6.1-sol",
              reason: null,
            });
            assert.isFalse(models(yield* registry.getProviders)[0]!.isLegacy);
            yield* Effect.gen(function* () {
              const restarted = yield* ProviderRegistry.ProviderRegistry;
              assert.isFalse(models(yield* restarted.getProviders)[0]!.isLegacy);
            }).pipe(Effect.provide(ProviderRegistry.layer));
          }).pipe(Effect.provide(runtimeServices));
        }),
    );

    it.effect("keeps consuming registry changes after one sync fails", () =>
      Effect.gen(function* () {
        const codexDriver = ProviderDriverKind.make("codex");
        const codexInstanceId = ProviderInstanceId.make("codex");
        const claudeDriver = ProviderDriverKind.make("claudeAgent");
        const claudeInstanceId = ProviderInstanceId.make("claudeAgent");
        const codexProvider = {
          instanceId: codexInstanceId,
          driver: codexDriver,
          status: "ready",
          enabled: true,
          installed: true,
          auth: { status: "authenticated" },
          checkedAt: "2026-04-29T10:00:00.000Z",
          version: "1.0.0",
          models: [],
          slashCommands: [],
          skills: [],
        } as const satisfies ServerProvider;
        const claudeProvider = {
          instanceId: claudeInstanceId,
          driver: claudeDriver,
          status: "ready",
          enabled: true,
          installed: true,
          auth: { status: "authenticated" },
          checkedAt: "2026-04-29T10:01:00.000Z",
          version: "1.0.0",
          models: [],
          slashCommands: [],
          skills: [],
        } as const satisfies ServerProvider;
        const makeInstance = (provider: ServerProvider): ProviderInstance => ({
          instanceId: provider.instanceId,
          driverKind: provider.driver,
          continuationIdentity: {
            driverKind: provider.driver,
            continuationKey: `${provider.driver}:instance:${provider.instanceId}`,
          },
          displayName: undefined,
          enabled: true,
          snapshot: {
            resolveMaintenance: () =>
              Effect.succeed(
                makeManualOnlyProviderMaintenanceCapabilities({
                  provider: provider.driver,
                  packageName: null,
                }),
              ),
            getSnapshot: Effect.succeed(provider),
            refresh: Effect.succeed(provider),
            streamChanges: Stream.empty,
            applyUsageLimits: () => Effect.void,
          },
          orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
          textGeneration: {} as ProviderInstance["textGeneration"],
        });
        const codexInstance = makeInstance(codexProvider);
        const claudeInstance = makeInstance(claudeProvider);
        const changes = yield* PubSub.unbounded<void>();
        const instancesRef = yield* Ref.make<ReadonlyArray<ProviderInstance>>([codexInstance]);
        const failNextList = yield* Ref.make(false);
        const wait = () => Effect.yieldNow;
        const layerInstanceRegistry = Layer.succeed(
          ProviderInstanceRegistry.ProviderInstanceRegistry,
          {
            getInstance: (instanceId) =>
              Ref.get(instancesRef).pipe(
                Effect.map((instances) =>
                  instances.find((instance) => instance.instanceId === instanceId),
                ),
              ),
            listInstances: Effect.gen(function* () {
              const shouldFail = yield* Ref.get(failNextList);
              if (shouldFail) {
                yield* Ref.set(failNextList, false);
                return yield* Effect.die(new Error("simulated registry list failure"));
              }
              return yield* Ref.get(instancesRef);
            }),
            listUnavailable: Effect.succeed([]),
            streamChanges: Stream.fromPubSub(changes),
            subscribeChanges: PubSub.subscribe(changes),
          },
        );
        const scope = yield* Scope.make();
        yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
        const runtimeServices = yield* Layer.build(
          ProviderRegistry.layer.pipe(
            Layer.provideMerge(layerInstanceRegistry),
            Layer.provideMerge(
              ServerConfig.layerTest(process.cwd(), {
                prefix: "t3-provider-registry-sync-failure-",
              }),
            ),
            Layer.provideMerge(layerBackgroundPolicyAlwaysRun),
            Layer.provideMerge(NodeServices.layer),
          ),
        ).pipe(Scope.provide(scope));

        yield* Effect.gen(function* () {
          const registry = yield* ProviderRegistry.ProviderRegistry;
          assert.deepStrictEqual(yield* registry.getProviders, [
            withBundledCompatibility(codexProvider),
          ]);

          yield* Ref.set(failNextList, true);
          yield* PubSub.publish(changes, undefined);

          yield* Ref.set(instancesRef, [codexInstance, claudeInstance]);
          yield* PubSub.publish(changes, undefined);

          let providers = yield* registry.getProviders;
          for (
            let attempt = 0;
            attempt < 50 && !providers.some((provider) => provider.instanceId === claudeInstanceId);
            attempt += 1
          ) {
            yield* wait();
            providers = yield* registry.getProviders;
          }

          assert.deepStrictEqual(
            providers.map((provider) => provider.instanceId).toSorted(),
            [codexInstanceId, claudeInstanceId].toSorted(),
          );
        }).pipe(Effect.provide(runtimeServices));
      }),
    );

    it.effect("an account added again under a removed one's name starts without its failure", () =>
      Effect.gen(function* () {
        const driver = ProviderDriverKind.make("grok");
        const work = ProviderInstanceId.make("grok_work");
        const provider = {
          instanceId: work,
          driver,
          status: "ready",
          enabled: true,
          installed: true,
          auth: { status: "authenticated" },
          checkedAt: "2026-04-29T10:00:00.000Z",
          version: "1.0.0",
          models: [],
          slashCommands: [],
          skills: [],
        } as const satisfies ServerProvider;
        const makeInstance = (): ProviderInstance => ({
          instanceId: work,
          driverKind: driver,
          continuationIdentity: { driverKind: driver, continuationKey: "grok:instance:grok_work" },
          displayName: "Work",
          enabled: true,
          snapshot: {
            resolveMaintenance: () =>
              Effect.succeed(
                makeManualOnlyProviderMaintenanceCapabilities({
                  provider: driver,
                  packageName: null,
                }),
              ),
            getSnapshot: Effect.succeed(provider),
            refresh: Effect.succeed(provider),
            streamChanges: Stream.empty,
            applyUsageLimits: () => Effect.void,
          },
          orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
          textGeneration: {} as ProviderInstance["textGeneration"],
        });
        const changes = yield* PubSub.unbounded<void>();
        const instances = yield* Ref.make<ReadonlyArray<ProviderInstance>>([makeInstance()]);
        const layerInstanceRegistry = Layer.succeed(
          ProviderInstanceRegistry.ProviderInstanceRegistry,
          {
            getInstance: (instanceId) =>
              Ref.get(instances).pipe(
                Effect.map((current) => current.find((entry) => entry.instanceId === instanceId)),
              ),
            listInstances: Ref.get(instances),
            listUnavailable: Effect.succeed([]),
            streamChanges: Stream.fromPubSub(changes),
            subscribeChanges: PubSub.subscribe(changes),
          },
        );
        const scope = yield* Scope.make();
        yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
        const runtimeServices = yield* Layer.build(
          ProviderRegistry.layer.pipe(
            Layer.provideMerge(layerInstanceRegistry),
            Layer.provideMerge(
              ServerConfig.layerTest(process.cwd(), { prefix: "t3-provider-registry-re-added-" }),
            ),
            Layer.provideMerge(layerBackgroundPolicyAlwaysRun),
            Layer.provideMerge(NodeServices.layer),
          ),
        ).pipe(Scope.provide(scope));
        yield* Effect.gen(function* () {
          const registry = yield* ProviderRegistry.ProviderRegistry;
          const listedAfter = (next: ReadonlyArray<ProviderInstance>) =>
            Effect.gen(function* () {
              const seen = yield* registry.streamChanges.pipe(
                Stream.filter((providers) => providers.length === next.length),
                Stream.runHead,
                Effect.forkChild({ startImmediately: true }),
              );
              yield* Ref.set(instances, next);
              yield* PubSub.publish(changes, undefined);
              return Option.getOrThrow(yield* Fiber.join(seen));
            });
          const spent = {
            kind: "billing_error",
            outOfCredit: true,
            message: "Budget exhausted.",
            occurredAt: "2026-04-29T10:05:00.000Z",
          } as const;
          yield* registry.setProviderRecentFailure({ instanceId: work, failure: spent });
          assert.deepEqual((yield* registry.getProviders)[0]?.recentFailure, spent);
          yield* listedAfter([]);
          const [added] = yield* listedAfter([makeInstance()]);
          assert.equal(added?.instanceId, work);
          assert.isUndefined(added?.recentFailure);
        }).pipe(Effect.provide(runtimeServices));
      }),
    );

    // This test intentionally avoids `mockCommandSpawnerLayer` so the real
    // `probeCodexAppServerProvider` path runs — including the full
    // `codex app-server` RPC handshake via `CodexClient.layerChildProcess`.
    // We point `binaryPath` at a name that cannot exist on any machine so
    // the real `ChildProcessSpawner` deterministically returns ENOENT; the
    // probe wraps that as `CodexAppServerSpawnError` and
    // `checkCodexProviderStatus` turns it into the user-visible "not
    // installed" error snapshot. If the aggregator's `syncLiveSources`
    // breaks — the `codex_personal`-never-probes bug we are guarding
    // against — that snapshot never lands in `getProviders` and the
    // assertions below fail.
    it.effect("propagates real Codex probe failures to the aggregator at boot", () =>
      Effect.gen(function* () {
        const missingBinary = `t3code_codex_missing_`;
        const serverSettings = yield* makeMutableServerSettingsService(
          decodeServerSettings(
            deepMerge(encodedDefaultServerSettings, {
              // `providerInstances` keys are branded `ProviderInstanceId`;
              // the branded index signature rejects plain string literals
              // at the TS level even though the runtime schema happily
              // accepts + decodes them. Cast the patch to `unknown` so
              // the `Schema.decodeSync` below does the real validation.
              providerInstances: {
                // Disable every built-in probe that would otherwise spawn
                // on the CI host. `enabled: false` short-circuits each
                // driver's probe *before* it touches the spawner, so the
                // test environment stays isolated from the dev
                // machine's PATH.
                ...disabledDefaultSlots("codex", "claudeAgent", "cursor", "grok", "opencode"),
                // Matches the shape the user had in `.t3/dev/settings.json`
                // when the bug was reported: a custom enabled Codex instance
                // pointing at a binary the server has to actually spawn.
                codex_personal: {
                  driver: "codex",
                  displayName: "Codex Personal",
                  enabled: true,
                  config: {
                    binaryPath: missingBinary,
                    homePath: `/tmp/${missingBinary}_home`,
                  },
                },
              } as unknown as ContractServerSettings["providerInstances"],
            }),
          ),
        );
        const scope = yield* Scope.make();
        yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
        const layerProviderRegistry = ProviderRegistry.layer.pipe(
          Layer.provideMerge(ProviderInstanceRegistryHydration.layer),
          Layer.provideMerge(AntigravityInstallation.AntigravityInstallation.layer),
          Layer.provideMerge(
            Layer.succeed(ServerSettingsModule.ServerSettingsService, serverSettings),
          ),
          Layer.provideMerge(ServerSecretStore.layer),
          Layer.provideMerge(
            ServerConfig.layerTest(process.cwd(), {
              prefix: "t3-provider-registry-",
            }),
          ),
          Layer.provideMerge(layerTestHttpClient),
          Layer.provideMerge(
            Layer.succeed(
              ProviderEventLoggers.ProviderEventLoggers,
              ProviderEventLoggers.NoOpProviderEventLoggers,
            ),
          ),
          Layer.provideMerge(ProviderLatestVersions.layer),
          Layer.provideMerge(McpProviderSessions.layer),
          Layer.provideMerge(ModelManifest.layerTest),
          Layer.provideMerge(ResetCreditCoordinator.layerTest),
          Layer.provideMerge(
            OpenCodeRuntime.layer.pipe(Layer.provide(OpenCodeServerLedger.layerTest)),
          ),
          Layer.provideMerge(layerBackgroundPolicyAlwaysRun),
          // NO spawner mock — `ChildProcessSpawner` is supplied by the
          // outer `NodeServices.layer` on `it.layer(...)` and will
          // genuinely spawn a subprocess. The missing-binary ENOENT is
          // what exercises the same failure mode as a misconfigured
          // production `binaryPath`.
        );
        const runtimeServices = yield* Layer.build(layerProviderRegistry).pipe(
          Scope.provide(scope),
        );

        yield* Effect.gen(function* () {
          const registry = yield* ProviderRegistry.ProviderRegistry;
          let providers = yield* registry.getProviders;
          for (
            let attempts = 0;
            attempts < 500 &&
            providers.find((provider) => provider.instanceId === "codex_personal")?.status !==
              "error";
            attempts += 1
          ) {
            // A real process fails to start here, which takes real time.
            yield* TestClock.withLive(Effect.sleep("10 millis"));
            providers = yield* registry.getProviders;
          }
          const codexPersonal = providers.find(
            (provider) => provider.instanceId === "codex_personal",
          );
          assert.notStrictEqual(
            codexPersonal,
            undefined,
            `Expected the aggregator to know about codex_personal; instead saw: ${providers
              .map((provider) => provider.instanceId)
              .join(", ")}`,
          );
          assert.strictEqual(
            codexPersonal?.status,
            "error",
            "Real Codex probe against a missing binary should surface as 'error' in the aggregator",
          );
          assert.strictEqual(codexPersonal?.installed, false);
          assert.include(codexPersonal?.message, missingBinary);
          assert.include(codexPersonal?.message, "Settings › Providers › Codex › Binary path");
        }).pipe(Effect.provide(runtimeServices));
      }),
    );

    // A binary path change must rebuild Codex and publish its new probe result.
    it.effect("re-probes when settings change the codex binaryPath", () =>
      Effect.gen(function* () {
        const firstMissing = `t3code_codex_first_`;
        const secondMissing = `t3code_codex_second_`;
        const spawnedCommands: Array<string> = [];
        const secondProbeStarted = yield* Deferred.make<void>();
        const releaseSecondProbe = yield* Deferred.make<void>();
        const allowLazySettingsStream = yield* Deferred.make<void>();
        const mutableServerSettings = yield* makeMutableServerSettingsService(
          decodeServerSettings(
            deepMerge(encodedDefaultServerSettings, {
              providerInstances: {
                ...disabledDefaultSlots("claudeAgent", "cursor", "grok", "opencode"),
                [ProviderInstanceId.make("codex")]: {
                  driver: ProviderDriverKind.make("codex"),
                  enabled: true,
                  config: { binaryPath: firstMissing },
                },
              },
            }),
          ),
        );
        const serverSettings = {
          ...mutableServerSettings,
          streamChanges: Stream.unwrap(
            Deferred.await(allowLazySettingsStream).pipe(
              Effect.as(mutableServerSettings.streamChanges),
            ),
          ),
        } satisfies ServerSettingsModule.ServerSettingsService["Service"];
        const scope = yield* Scope.make();
        yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
        const layerProviderRegistry = ProviderRegistry.layer.pipe(
          Layer.provideMerge(ProviderInstanceRegistryHydration.layer),
          Layer.provideMerge(AntigravityInstallation.AntigravityInstallation.layer),
          Layer.provideMerge(
            Layer.succeed(ServerSettingsModule.ServerSettingsService, serverSettings),
          ),
          Layer.provideMerge(ServerSecretStore.layer),
          Layer.provideMerge(
            ServerConfig.layerTest(process.cwd(), {
              prefix: "t3-provider-registry-",
            }),
          ),
          Layer.provideMerge(layerTestHttpClient),
          Layer.provideMerge(
            Layer.succeed(
              ProviderEventLoggers.ProviderEventLoggers,
              ProviderEventLoggers.NoOpProviderEventLoggers,
            ),
          ),
          Layer.provideMerge(ProviderLatestVersions.layer),
          Layer.provideMerge(McpProviderSessions.layer),
          Layer.provideMerge(ModelManifest.layerTest),
          Layer.provideMerge(ResetCreditCoordinator.layerTest),
          Layer.provideMerge(
            OpenCodeRuntime.layer.pipe(Layer.provide(OpenCodeServerLedger.layerTest)),
          ),
          Layer.updateService(ChildProcessSpawner.ChildProcessSpawner, (spawner) =>
            ChildProcessSpawner.make((command) => {
              if (command._tag !== "StandardCommand") return spawner.spawn(command);
              // OpenCode's limits reading probes its own binary; only Codex probes matter here.
              if (command.command === firstMissing || command.command === secondMissing) {
                spawnedCommands.push(command.command);
              }
              const beforeSpawn =
                command.command === secondMissing
                  ? Deferred.succeed(secondProbeStarted, undefined).pipe(
                      Effect.andThen(Deferred.await(releaseSecondProbe)),
                    )
                  : Effect.void;
              return beforeSpawn.pipe(Effect.andThen(spawner.spawn(command)));
            }),
          ),
          Layer.provideMerge(NodeServices.layer),
          Layer.provideMerge(layerBackgroundPolicyAlwaysRun),
        );
        const runtimeServices = yield* Layer.build(layerProviderRegistry).pipe(
          Scope.provide(scope),
        );

        yield* Effect.gen(function* () {
          const registry = yield* ProviderRegistry.ProviderRegistry;
          const codexSnapshots = registry.streamChanges.pipe(
            Stream.map((providers) =>
              providers.find((provider) => provider.instanceId === "codex"),
            ),
            Stream.filter((provider): provider is ServerProvider => provider !== undefined),
          );
          const firstError = yield* Stream.toPull(
            codexSnapshots.pipe(Stream.filter((provider) => provider.status === "error")),
          );
          const currentCodex = (yield* registry.getProviders).find(
            (provider) => provider.instanceId === "codex",
          );
          const initialCodex =
            currentCodex?.status === "error" ? currentCodex : (yield* firstError)[0];
          assert.strictEqual(initialCodex?.status, "error");
          assert.strictEqual(initialCodex?.installed, false);
          assert.deepStrictEqual(spawnedCommands, [firstMissing]);

          const pendingRebuild = yield* Stream.toPull(
            codexSnapshots.pipe(
              Stream.filter((provider) => provider.status === "warning" && !provider.installed),
            ),
          );
          yield* serverSettings.updateSettings({
            providerInstances: {
              ...disabledDefaultSlots("claudeAgent", "cursor", "grok", "opencode"),
              [ProviderInstanceId.make("codex")]: {
                driver: ProviderDriverKind.make("codex"),
                enabled: true,
                config: { binaryPath: secondMissing },
              },
            },
          });
          // Start the lazy stream only after publishing. A watcher that did
          // not subscribe before forking has already lost this update.
          yield* Deferred.succeed(allowLazySettingsStream, undefined);

          // Hold the second probe until the aggregator sees the rebuilt
          // instance. Its next error must come from the new executable.
          yield* Deferred.await(secondProbeStarted);
          yield* pendingRebuild;
          const rebuiltError = yield* Stream.toPull(
            codexSnapshots.pipe(Stream.filter((provider) => provider.status === "error")),
          );
          yield* Deferred.succeed(releaseSecondProbe, undefined);
          const [reprobedCodex] = yield* rebuiltError;
          assert.deepStrictEqual(spawnedCommands, [firstMissing, secondMissing]);
          assert.strictEqual(reprobedCodex?.status, "error");
          assert.strictEqual(reprobedCodex?.installed, false);
        }).pipe(Effect.provide(runtimeServices));
      }),
    );

    it.effect("includes unavailable instance snapshots in getProviders", () =>
      Effect.gen(function* () {
        const serverSettings = yield* makeMutableServerSettingsService(
          decodeServerSettings(
            deepMerge(encodedDefaultServerSettings, {
              providerInstances: {
                ...disabledDefaultSlots("codex", "claudeAgent", "cursor", "grok", "opencode"),
                ghost_main: {
                  driver: "ghostDriver",
                  displayName: "A fork-only driver we don't ship",
                  enabled: false,
                  config: { arbitrary: "payload" },
                },
              } as unknown as ContractServerSettings["providerInstances"],
            }),
          ),
        );
        const scope = yield* Scope.make();
        yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
        const layerProviderRegistry = ProviderRegistry.layer.pipe(
          Layer.provideMerge(ProviderInstanceRegistryHydration.layer),
          Layer.provideMerge(AntigravityInstallation.AntigravityInstallation.layer),
          Layer.provideMerge(
            Layer.succeed(ServerSettingsModule.ServerSettingsService, serverSettings),
          ),
          Layer.provideMerge(ServerSecretStore.layer),
          Layer.provideMerge(
            ServerConfig.layerTest(process.cwd(), {
              prefix: "t3-provider-registry-",
            }),
          ),
          Layer.provideMerge(layerTestHttpClient),
          Layer.provideMerge(
            Layer.succeed(
              ProviderEventLoggers.ProviderEventLoggers,
              ProviderEventLoggers.NoOpProviderEventLoggers,
            ),
          ),
          Layer.provideMerge(ProviderLatestVersions.layer),
          Layer.provideMerge(McpProviderSessions.layer),
          Layer.provideMerge(ModelManifest.layerTest),
          Layer.provideMerge(ResetCreditCoordinator.layerTest),
          Layer.provideMerge(
            OpenCodeRuntime.layer.pipe(Layer.provide(OpenCodeServerLedger.layerTest)),
          ),
          Layer.provideMerge(NodeServices.layer),
          Layer.provideMerge(layerBackgroundPolicyAlwaysRun),
        );
        const runtimeServices = yield* Layer.build(layerProviderRegistry).pipe(
          Scope.provide(scope),
        );

        yield* Effect.gen(function* () {
          const registry = yield* ProviderRegistry.ProviderRegistry;
          const providers = yield* registry.getProviders;
          const ghost = providers.find((provider) => provider.instanceId === "ghost_main");

          assert.notStrictEqual(ghost, undefined);
          assert.strictEqual(ghost?.driver, "ghostDriver");
          assert.strictEqual(ghost?.availability, "unavailable");
          assert.match(ghost?.unavailableReason ?? "", /ghostDriver/);
        }).pipe(Effect.provide(runtimeServices));
      }),
    );

    it.effect(
      "keeps Cursor disabled and skips provider probing when settings use their defaults",
      () =>
        Effect.gen(function* () {
          const serverSettings = yield* makeMutableServerSettingsService(
            decodeServerSettings(
              deepMerge(encodedDefaultServerSettings, {
                providerInstances: disabledDefaultSlots("codex", "grok"),
              }),
            ),
          );
          let cursorSpawned = false;
          const scope = yield* Scope.make();
          yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
          const layerProviderRegistry = ProviderRegistry.layer.pipe(
            Layer.provideMerge(ProviderInstanceRegistryHydration.layer),
            Layer.provideMerge(AntigravityInstallation.AntigravityInstallation.layer),
            Layer.provideMerge(
              Layer.succeed(ServerSettingsModule.ServerSettingsService, serverSettings),
            ),
            Layer.provideMerge(ServerSecretStore.layer),
            Layer.provideMerge(
              ServerConfig.layerTest(process.cwd(), {
                prefix: "t3-provider-registry-",
              }),
            ),
            Layer.provideMerge(layerTestHttpClient),
            Layer.provideMerge(
              Layer.succeed(
                ProviderEventLoggers.ProviderEventLoggers,
                ProviderEventLoggers.NoOpProviderEventLoggers,
              ),
            ),
            Layer.provideMerge(ProviderLatestVersions.layer),
            Layer.provideMerge(McpProviderSessions.layer),
            Layer.provideMerge(ModelManifest.layerTest),
            Layer.provideMerge(ResetCreditCoordinator.layerTest),
            Layer.provideMerge(
              OpenCodeRuntime.layer.pipe(Layer.provide(OpenCodeServerLedger.layerTest)),
            ),
            Layer.provideMerge(layerBackgroundPolicyAlwaysRun),
            Layer.provideMerge(
              layerMockCommandSpawner((command, args) => {
                if (command === "cursor-agent") {
                  cursorSpawned = true;
                }
                const joined = args.join(" ");
                if (joined === "--version") {
                  return {
                    stdout: `${command} 1.0.0\n`,
                    stderr: "",
                    code: 0,
                  };
                }
                if (joined === "auth status") {
                  return {
                    stdout: '{"authenticated":true}\n',
                    stderr: "",
                    code: 0,
                  };
                }
                throw new Error(`Unexpected args: ${command} ${joined}`);
              }),
            ),
          );
          const runtimeServices = yield* Layer.build(
            Layer.mergeAll(
              Layer.succeed(ServerSettingsModule.ServerSettingsService, serverSettings),
              layerProviderRegistry,
            ),
          ).pipe(Scope.provide(scope));

          yield* Effect.gen(function* () {
            const registry = yield* ProviderRegistry.ProviderRegistry;
            const providers = yield* registry.getProviders;
            const cursorProvider = providers.find(
              (provider) => provider.instanceId === ProviderInstanceId.make("cursor"),
            );

            assert.deepStrictEqual(providers.map((provider) => provider.instanceId).toSorted(), [
              "antigravity",
              "claudeAgent",
              "codex",
              "cursor",
              "grok",
              "muse",
              "opencode",
              "pi",
            ]);
            assert.strictEqual(cursorProvider?.enabled, false);
            assert.strictEqual(cursorProvider?.status, "disabled");
            assert.strictEqual(cursorProvider?.message, "Cursor is disabled in SSHCode settings.");
            const museProvider = providers.find((provider) => provider.driver === "muse");
            assert.strictEqual(museProvider?.enabled, false);
            assert.strictEqual(museProvider?.status, "disabled");
            assert.strictEqual(cursorSpawned, false);
          }).pipe(Effect.provide(runtimeServices));
        }),
    );

    it.effect("skips codex probes entirely when the provider is disabled", () =>
      Effect.gen(function* () {
        const status = yield* checkCodexProviderStatus(disabledCodexSettings).pipe(
          Effect.provide(layerFailingSpawner("spawn codex ENOENT")),
        );
        assert.strictEqual(status.enabled, false);
        assert.strictEqual(status.status, "disabled");
        assert.strictEqual(status.installed, false);
        assert.strictEqual(status.message, "Codex is disabled in SSHCode settings.");
      }),
    );
  });

  // ── checkClaudeProviderStatus tests ──────────────────────────

  describe("checkClaudeProviderStatus", () => {
    it.effect("returns ready when claude is installed and authenticated", () =>
      Effect.gen(function* () {
        const status = yield* checkClaudeProviderStatus(
          defaultClaudeSettings,
          claudeCapabilities(),
        );
        assert.strictEqual(status.status, "ready");
        assert.strictEqual(status.installed, true);
        assert.strictEqual(status.auth.status, "authenticated");
      }).pipe(
        Effect.provide(
          layerMockSpawner((args) => {
            const joined = args.join(" ");
            if (joined === "--version") return { stdout: "1.0.0\n", stderr: "", code: 0 };
            if (joined === "auth status")
              return {
                stdout: '{"loggedIn":true,"authMethod":"claude.ai"}\n',
                stderr: "",
                code: 0,
              };
            throw new Error(`Unexpected args: ${joined}`);
          }),
        ),
      ),
    );

    it.effect("returns ready and labels Bedrock-backed Claude as authenticated", () =>
      Effect.gen(function* () {
        // Bedrock authenticates via external AWS credentials, so the SDK init
        // reports only `apiProvider` with no subscription or token.
        const status = yield* checkClaudeProviderStatus(
          defaultClaudeSettings,
          claudeCapabilities({ apiProvider: "bedrock" }),
        );
        assert.strictEqual(status.status, "ready");
        assert.strictEqual(status.installed, true);
        assert.strictEqual(status.auth.status, "authenticated");
        assert.strictEqual(status.auth.type, "bedrock");
        assert.strictEqual(status.auth.label, "Amazon Bedrock");
      }).pipe(
        Effect.provide(
          layerMockSpawner((args) => {
            const joined = args.join(" ");
            if (joined === "--version") return { stdout: "1.0.0\n", stderr: "", code: 0 };
            throw new Error(`Unexpected args: ${joined}`);
          }),
        ),
      ),
    );

    it.effect("reports a logged-out CLI as unauthenticated", () =>
      Effect.gen(function* () {
        // The capability probe resolves for a logged-out CLI, so `tokenSource:
        // "none"` is the only thing separating it from an authenticated one.
        const status = yield* checkClaudeProviderStatus(
          defaultClaudeSettings,
          claudeCapabilities({
            tokenSource: "none",
            apiKeySource: "none",
            apiProvider: "firstParty",
          }),
        );
        assert.strictEqual(status.status, "error");
        assert.strictEqual(status.auth.status, "unauthenticated");
        assert.include(status.message, "`claude auth login`");
        // Named here, or the registry keeps offering them from the list it made before it
        // knew the version, and they retire what the user's other accounts can run.
        assert.isAbove(status.updateRequiredModels?.length ?? 0, 0);

        // The plain command would sign in the main account again, not this one.
        const second = yield* checkClaudeProviderStatus(
          { ...defaultClaudeSettings, homePath: "/tmp/claude-second" },
          claudeCapabilities({
            tokenSource: "none",
            apiKeySource: "none",
            apiProvider: "firstParty",
          }),
        );
        assert.include(second.message, "`CLAUDE_CONFIG_DIR=/tmp/claude-second claude auth login`");
      }).pipe(
        Effect.provide(
          layerMockSpawner((args) => {
            const joined = args.join(" ");
            if (joined === "--version") return { stdout: "1.0.0\n", stderr: "", code: 0 };
            throw new Error(`Unexpected args: ${joined}`);
          }),
        ),
      ),
    );

    it.effect("keeps an API key install authenticated when it reports no token source", () =>
      Effect.gen(function* () {
        // `ANTHROPIC_API_KEY` never populates `tokenSource`, so reading that
        // field alone would log the install out.
        const status = yield* checkClaudeProviderStatus(
          defaultClaudeSettings,
          claudeCapabilities({
            tokenSource: "none",
            apiKeySource: "ANTHROPIC_API_KEY",
            apiProvider: "firstParty",
          }),
        );
        assert.strictEqual(status.status, "ready");
        assert.strictEqual(status.auth.status, "authenticated");
      }).pipe(
        Effect.provide(
          layerMockSpawner((args) => {
            const joined = args.join(" ");
            if (joined === "--version") return { stdout: "1.0.0\n", stderr: "", code: 0 };
            throw new Error(`Unexpected args: ${joined}`);
          }),
        ),
      ),
    );

    it.effect("keeps a third-party backend authenticated without any token source", () =>
      Effect.gen(function* () {
        // Bedrock and Vertex authenticate outside the CLI, so the account
        // payload is empty by design rather than because nobody logged in.
        const status = yield* checkClaudeProviderStatus(
          defaultClaudeSettings,
          claudeCapabilities({ tokenSource: "none", apiProvider: "bedrock" }),
        );
        assert.strictEqual(status.status, "ready");
        assert.strictEqual(status.auth.status, "authenticated");
      }).pipe(
        Effect.provide(
          layerMockSpawner((args) => {
            const joined = args.join(" ");
            if (joined === "--version") return { stdout: "1.0.0\n", stderr: "", code: 0 };
            throw new Error(`Unexpected args: ${joined}`);
          }),
        ),
      ),
    );

    it.effect("keeps a CLI that says nothing about its account authenticated", () =>
      Effect.gen(function* () {
        // Profile-authenticated installs report no token source at all, and a
        // CLI too old to send an account payload reports nothing whatsoever.
        // Only `tokenSource: "none"` disproves authentication; saying nothing
        // is not the same as saying no.
        const status = yield* checkClaudeProviderStatus(
          defaultClaudeSettings,
          claudeCapabilities(),
        );
        assert.strictEqual(status.status, "ready");
        assert.strictEqual(status.auth.status, "authenticated");
      }).pipe(
        Effect.provide(
          layerMockSpawner((args) => {
            const joined = args.join(" ");
            if (joined === "--version") return { stdout: "1.0.0\n", stderr: "", code: 0 };
            throw new Error(`Unexpected args: ${joined}`);
          }),
        ),
      ),
    );

    it.effect("returns a display label for claude subscription types", () =>
      Effect.gen(function* () {
        const status = yield* checkClaudeProviderStatus(
          defaultClaudeSettings,
          claudeCapabilities({ subscriptionType: "maxplan" }),
        );
        assert.strictEqual(status.status, "ready");
        assert.strictEqual(status.auth.status, "authenticated");
        assert.strictEqual(status.auth.type, "maxplan");
        assert.strictEqual(status.auth.label, "Claude Max Subscription");
      }).pipe(
        Effect.provide(
          layerMockSpawner((args) => {
            const joined = args.join(" ");
            if (joined === "--version") return { stdout: "1.0.0\n", stderr: "", code: 0 };
            if (joined === "auth status")
              return {
                stdout: '{"loggedIn":true,"authMethod":"claude.ai"}\n',
                stderr: "",
                code: 0,
              };
            throw new Error(`Unexpected args: ${joined}`);
          }),
        ),
      ),
    );

    it.effect("reads banked resets only for subscription logins", () =>
      Effect.gen(function* () {
        const check = (overrides: Partial<TestClaudeCapabilities>) =>
          checkClaudeProviderStatus(
            defaultClaudeSettings,
            () =>
              Effect.succeed({
                email: undefined,
                subscriptionType: undefined,
                tokenSource: undefined,
                apiKeySource: undefined,
                apiProvider: undefined,
                slashCommands: [],
                usage: { rate_limits_available: true, rate_limits: {} },
                ...overrides,
              }),
            undefined,
            undefined,
            undefined,
            undefined,
            () => Effect.succeed({ availableCount: 2 }),
          );
        const subscription = yield* check({ subscriptionType: "max" });
        const bedrock = yield* check({ apiProvider: "bedrock" });
        assert.deepStrictEqual(subscription.usageLimits?.resetCredits, { availableCount: 2 });
        assert.strictEqual(bedrock.usageLimits?.resetCredits, undefined);
      }).pipe(
        Effect.provide(
          layerMockSpawner((args) => {
            const joined = args.join(" ");
            if (joined === "--version") return { stdout: "1.0.0\n", stderr: "", code: 0 };
            throw new Error(`Unexpected args: ${joined}`);
          }),
        ),
      ),
    );

    it.effect("does not duplicate Claude in full subscription labels", () =>
      Effect.gen(function* () {
        const status = yield* checkClaudeProviderStatus(
          defaultClaudeSettings,
          claudeCapabilities({
            subscriptionType: "Claude Max Subscription",
          }),
        );
        assert.strictEqual(status.auth.status, "authenticated");
        assert.strictEqual(status.auth.type, "Claude Max Subscription");
        assert.strictEqual(status.auth.label, "Claude Max Subscription");
      }).pipe(
        Effect.provide(
          layerMockSpawner((args) => {
            const joined = args.join(" ");
            if (joined === "--version") return { stdout: "1.0.0\n", stderr: "", code: 0 };
            throw new Error(`Unexpected args: ${joined}`);
          }),
        ),
      ),
    );

    it.effect("does not duplicate Claude in provider-prefixed subscription names", () =>
      Effect.gen(function* () {
        const status = yield* checkClaudeProviderStatus(
          defaultClaudeSettings,
          claudeCapabilities({
            subscriptionType: "Claude Max",
          }),
        );
        assert.strictEqual(status.auth.status, "authenticated");
        assert.strictEqual(status.auth.type, "Claude Max");
        assert.strictEqual(status.auth.label, "Claude Max Subscription");
      }).pipe(
        Effect.provide(
          layerMockSpawner((args) => {
            const joined = args.join(" ");
            if (joined === "--version") return { stdout: "1.0.0\n", stderr: "", code: 0 };
            throw new Error(`Unexpected args: ${joined}`);
          }),
        ),
      ),
    );

    it.effect("returns claude auth email from initialization result", () =>
      Effect.gen(function* () {
        const status = yield* checkClaudeProviderStatus(
          defaultClaudeSettings,
          claudeCapabilities({ email: "claude@example.com" }),
        );
        assert.strictEqual(status.auth.status, "authenticated");
        assert.strictEqual(status.auth.email, "claude@example.com");
      }).pipe(
        Effect.provide(
          layerMockSpawner((args) => {
            const joined = args.join(" ");
            if (joined === "--version") return { stdout: "1.0.0\n", stderr: "", code: 0 };
            if (joined === "auth status")
              return {
                stdout:
                  '{"loggedIn":true,"authMethod":"claude.ai","account":{"email":"claude@example.com"}}\n',
                stderr: "",
                code: 0,
              };
            throw new Error(`Unexpected args: ${joined}`);
          }),
        ),
      ),
    );

    it.effect("starts new threads on Claude Code's own model and effort", () => {
      const recorded = recordingMockSpawnerLayer((args) => {
        const joined = args.join(" ");
        // A current CLI, so the catalog isn't trimmed to models an old one supports.
        if (joined === "--version") return { stdout: "99.0.0\n", stderr: "", code: 0 };
        if (joined === "auth status")
          return {
            stdout: '{"loggedIn":true,"authMethod":"claude.ai"}\n',
            stderr: "",
            code: 0,
          };
        throw new Error(`Unexpected args: ${joined}`);
      });

      return Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const claudeConfigDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-claude-native-",
        });
        yield* fileSystem.writeFileString(
          path.join(claudeConfigDir, "settings.json"),
          JSON.stringify({
            permissions: { allow: [] },
            model: "sonnet",
            effortLevel: "high",
            autoCompactWindow: 512000,
          }),
        );
        const status = yield* checkClaudeProviderStatus(
          { ...defaultClaudeSettings, homePath: claudeConfigDir },
          claudeCapabilities(),
        );

        assert.strictEqual(status.nativeAutoCompactTokens, 512000);
        assert.deepStrictEqual(status.models[0]?.capabilities?.compaction, {
          kind: "window",
          tokens: 512000,
        });
        const defaults = status.models.filter((model) => model.isDefault);
        assert.deepStrictEqual(
          defaults.map((model) => model.slug),
          ["claude-sonnet-5-5"],
        );
        const effort = defaults[0]?.capabilities?.optionDescriptors?.find(
          (descriptor) => descriptor.id === "effort",
        );
        assert.strictEqual(effort?.type === "select" ? effort.currentValue : undefined, "high");
      }).pipe(Effect.scoped, Effect.provide(recorded.layer));
    });

    it.effect("runs Claude status probes with the configured CLAUDE_CONFIG_DIR", () => {
      const claudeConfigDir = "/tmp/t3code-claude-home";
      const recorded = recordingMockSpawnerLayer((args) => {
        const joined = args.join(" ");
        if (joined === "--version") return { stdout: "1.0.0\n", stderr: "", code: 0 };
        if (joined === "auth status")
          return {
            stdout: '{"loggedIn":true,"authMethod":"claude.ai"}\n',
            stderr: "",
            code: 0,
          };
        throw new Error(`Unexpected args: ${joined}`);
      });

      return Effect.gen(function* () {
        const status = yield* checkClaudeProviderStatus(
          {
            ...defaultClaudeSettings,
            homePath: claudeConfigDir,
          },
          claudeCapabilities(),
        );
        assert.strictEqual(status.status, "ready");
        // The home is resolved through the host Path before it reaches the env.
        assert.deepStrictEqual(
          recorded.commands.map((command) => command.env?.CLAUDE_CONFIG_DIR),
          [(yield* Path.Path).resolve(claudeConfigDir)],
        );
      }).pipe(Effect.provide(recorded.layer));
    });

    it.effect("includes probed claude slash commands in the provider snapshot", () =>
      Effect.gen(function* () {
        const status = yield* checkClaudeProviderStatus(
          defaultClaudeSettings,
          claudeCapabilities({
            subscriptionType: "maxplan",
            slashCommands: [
              {
                name: "review",
                description: "Review a pull request",
                input: { hint: "pr-or-branch" },
              },
            ],
          }),
        );

        assert.deepStrictEqual(status.slashCommands.slice(1), [
          CLAUDE_BTW_SLASH_COMMAND,
          {
            name: "review",
            description: "Review a pull request",
            input: { hint: "pr-or-branch" },
          },
        ]);
      }).pipe(
        Effect.provide(
          layerMockSpawner((args) => {
            const joined = args.join(" ");
            if (joined === "--version") return { stdout: "1.0.0\n", stderr: "", code: 0 };
            if (joined === "auth status")
              return {
                stdout: '{"loggedIn":true,"authMethod":"claude.ai"}\n',
                stderr: "",
                code: 0,
              };
            throw new Error(`Unexpected args: ${joined}`);
          }),
        ),
      ),
    );

    it.effect("deduplicates probed claude slash commands by name", () =>
      Effect.gen(function* () {
        const status = yield* checkClaudeProviderStatus(
          defaultClaudeSettings,
          claudeCapabilities({
            subscriptionType: "maxplan",
            slashCommands: [
              {
                name: "ui",
                description: "Explore and refine UI",
              },
              {
                name: "ui",
                input: { hint: "component-or-screen" },
              },
            ],
          }),
        );

        assert.deepStrictEqual(status.slashCommands, [
          COMPACT_SLASH_COMMAND,
          CLAUDE_BTW_SLASH_COMMAND,
          {
            name: "ui",
            description: "Explore and refine UI",
            input: { hint: "component-or-screen" },
          },
        ]);
      }).pipe(
        Effect.provide(
          layerMockSpawner((args) => {
            const joined = args.join(" ");
            if (joined === "--version") return { stdout: "1.0.0\n", stderr: "", code: 0 };
            if (joined === "auth status")
              return {
                stdout: '{"loggedIn":true,"authMethod":"claude.ai"}\n',
                stderr: "",
                code: 0,
              };
            throw new Error(`Unexpected args: ${joined}`);
          }),
        ),
      ),
    );

    // What Claude Code 2.1 reports for a key in the environment, with and without a plan
    // login beside it, for `apiKeyHelper` and for a Console sign-in. Without the type, the
    // model choice counts the account as covered by a plan.
    it.effect.each([
      { tokenSource: "none", apiKeySource: "ANTHROPIC_API_KEY" },
      { tokenSource: "claude.ai", apiKeySource: "ANTHROPIC_API_KEY" },
      { tokenSource: "apiKeyHelper", apiKeySource: "apiKeyHelper" },
      { tokenSource: "none", apiKeySource: "/login managed key" },
    ])("a claude account billed by $apiKeySource beside $tokenSource is an api key", (account) =>
      Effect.gen(function* () {
        const status = yield* checkClaudeProviderStatus(
          defaultClaudeSettings,
          claudeCapabilities({ ...account, apiProvider: "firstParty" }),
        );
        assert.strictEqual(status.auth.status, "authenticated");
        assert.strictEqual(status.auth.type, "apiKey");
        assert.strictEqual(status.auth.label, "Claude API Key");
      }).pipe(
        Effect.provide(layerMockSpawner(() => ({ stdout: "2.1.358\n", stderr: "", code: 0 }))),
      ),
    );

    it.effect("returns an api key label for claude api key auth", () =>
      Effect.gen(function* () {
        const status = yield* checkClaudeProviderStatus(
          defaultClaudeSettings,
          claudeCapabilities({ tokenSource: "ANTHROPIC_AUTH_TOKEN" }),
        );
        assert.strictEqual(status.status, "ready");
        assert.strictEqual(status.auth.status, "authenticated");
        assert.strictEqual(status.auth.type, "apiKey");
        assert.strictEqual(status.auth.label, "Claude API Key");
        // A key has no plan limits, so Usage never lists it as "Could not read limits".
        assert.strictEqual(status.usageLimits, undefined);
      }).pipe(
        Effect.provide(
          layerMockSpawner((args) => {
            const joined = args.join(" ");
            if (joined === "--version") return { stdout: "1.0.0\n", stderr: "", code: 0 };
            if (joined === "auth status")
              return {
                stdout: '{"loggedIn":true,"authMethod":"api-key"}\n',
                stderr: "",
                code: 0,
              };
            throw new Error(`Unexpected args: ${joined}`);
          }),
        ),
      ),
    );

    it.effect("returns unavailable when claude is missing", () =>
      Effect.gen(function* () {
        const status = yield* checkClaudeProviderStatus(
          defaultClaudeSettings,
          claudeCapabilities(),
        );
        assert.strictEqual(status.status, "error");
        assert.strictEqual(status.installed, false);
        assert.strictEqual(status.auth.status, "unknown");
        // The words name the way out, not the program's file or PATH.
        assert.include(status.message, "Claude Code is not installed on this computer.");
        assert.include(status.message, "https://claude.ai/install.sh");

        const moved = yield* checkClaudeProviderStatus(
          { ...defaultClaudeSettings, binaryPath: "/opt/gone/claude" },
          claudeCapabilities(),
        );
        assert.include(moved.message, "Could not find Claude Code at `/opt/gone/claude`.");
      }).pipe(Effect.provide(layerFailingSpawner("spawn claude ENOENT"))),
    );

    it.effect("waits for a first start that is slow, and says when it never answers", () =>
      Effect.gen(function* () {
        const killCalls = yield* Ref.make(0);
        const started = yield* Deferred.make<void>();
        const check = yield* checkClaudeProviderStatus(
          defaultClaudeSettings,
          claudeCapabilities(),
        ).pipe(Effect.provide(layerHangingScopedSpawner(killCalls, started)), Effect.forkChild);
        yield* Deferred.await(started);
        yield* TestClock.adjust("10 seconds");
        assert.strictEqual(yield* Ref.get(killCalls), 0);
        yield* TestClock.adjust("10 seconds");
        const status = yield* Fiber.join(check);
        assert.strictEqual(yield* Ref.get(killCalls), 1);
        assert.strictEqual(status.status, "error");
        assert.include(status.message, "did not answer in time");
      }),
    );

    it.effect("returns error when version check fails with non-zero exit code", () => {
      const secretStderr = "Something went wrong: secret-token-value";
      return Effect.gen(function* () {
        const status = yield* checkClaudeProviderStatus(
          defaultClaudeSettings,
          claudeCapabilities(),
        );
        assert.strictEqual(status.status, "error");
        assert.strictEqual(status.installed, true);
        assert.strictEqual(
          status.message,
          "Claude is installed, but it did not start. Run it in a terminal to see why.",
        );
        assert.ok(!(status.message ?? "").includes(secretStderr));
      }).pipe(
        Effect.provide(
          layerMockSpawner((args) => {
            const joined = args.join(" ");
            if (joined === "--version")
              return {
                stdout: "",
                stderr: secretStderr,
                code: 1,
              };
            throw new Error(`Unexpected args: ${joined}`);
          }),
        ),
      );
    });

    it.effect("returns warning when the Claude initialization result is unavailable", () =>
      Effect.gen(function* () {
        const status = yield* checkClaudeProviderStatus(
          defaultClaudeSettings,
          noClaudeCapabilities,
        );
        assert.strictEqual(status.status, "warning");
        assert.strictEqual(status.refreshing, true);
        assert.strictEqual(status.installed, true);
        assert.strictEqual(status.auth.status, "unknown");
        assert.strictEqual(
          status.message,
          "Could not verify Claude authentication status from initialization result.",
        );
      }).pipe(
        Effect.provide(
          layerMockSpawner((args) => {
            const joined = args.join(" ");
            if (joined === "--version") return { stdout: "2.1.330\n", stderr: "", code: 0 };
            if (joined === "auth status")
              return {
                stdout: '{"loggedIn":false}\n',
                stderr: "",
                code: 1,
              };
            throw new Error(`Unexpected args: ${joined}`);
          }),
        ),
      ),
    );
  });
});
