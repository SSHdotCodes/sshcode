import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  DEFAULT_AGENT_BEHAVIOR,
  DEFAULT_SERVER_SETTINGS,
  ThreadId,
  type ServerSettings,
} from "@t3tools/contracts";
import {
  currentAgentBehavior,
  registerAgentBehavior,
  registerGradingEnabled,
  registerRankedTaskKinds,
} from "@t3tools/provider-core/server/orchestrationInstructions";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as LocalFiles from "../assets/LocalFileAttachments.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import { claudeInstructionSettingsKey } from "../orchestration-v2/Adapters/ClaudeAdapterV2.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import * as UsageLimitSources from "../usage/UsageLimitSources.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";

const threadId = ThreadId.make("thread-startup-settings");

// The key a Claude process for this chat would store, from the lookups as they are now.
const instructionsKey = () =>
  claudeInstructionSettingsKey({
    threadId,
    subagentsEnabled: () => true,
    isSubagent: false,
    hasT3Mcp: true,
  });

const serviceLayer = (settings: {
  readonly getProviderPolicy: Effect.Effect<ServerSettings>;
  readonly changes: Stream.Stream<ServerSettings>;
}) =>
  serviceLayerWith(
    Layer.mock(ServerSettingsService.ServerSettingsService)({
      getProviderPolicy: settings.getProviderPolicy,
      subscribeChanges: Effect.succeed(settings.changes),
    }),
  );

const serviceLayerWith = (
  settingsLayer: Layer.Layer<ServerSettingsService.ServerSettingsService>,
) =>
  OrchestratorMcpService.layer.pipe(
    Layer.provide(Layer.mock(LocalFiles.LocalFileAttachments)({})),
    Layer.provide(
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
        namedProjectsRoot: "/unused",
        folderForThread: () => Effect.succeedNone,
      }),
    ),
    Layer.provide(Layer.mock(UsageLimitSources.UsageLimitSources)({ current: Effect.succeed([]) })),
    Layer.provide(Layer.mock(ThreadLaunchService.ThreadLaunchService)({})),
    Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
    Layer.provide(Layer.mock(ThreadManagementService.ThreadManagementService)({})),
    Layer.provide(Layer.mock(ProviderRegistry.ProviderRegistry)({})),
    Layer.provide(Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({})),
    Layer.provide(Layer.mock(ScheduledTaskService.ScheduledTaskService)({})),
    Layer.provide(Layer.mock(SecretRequests.SecretRequests)({})),
    Layer.provide(Layer.mock(ProjectService.ProjectService)({})),
    Layer.provide(settingsLayer),
    Layer.provide(NodeCrypto.layer),
    Layer.provide(NodeServices.layer),
  );

const resetLookups = Effect.addFinalizer(() =>
  Effect.sync(() => {
    registerAgentBehavior(() => DEFAULT_AGENT_BEHAVIOR);
    registerGradingEnabled(() => true);
    registerRankedTaskKinds(() => null);
  }),
);

const lowTokens: ServerSettings = {
  ...DEFAULT_SERVER_SETTINGS,
  agentBehavior: { ...DEFAULT_SERVER_SETTINGS.agentBehavior, tokens: "low" },
};

describe("OrchestratorMcpService startup settings", () => {
  it.effect("is ready only once the agent rules follow the saved settings", () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* resetLookups;
        const gate = yield* Deferred.make<ServerSettings>();
        const build = yield* Layer.build(
          serviceLayer({ getProviderPolicy: Deferred.await(gate), changes: Stream.never }),
        ).pipe(Effect.forkScoped);
        // Still reading settings (secrets live in the keychain): not ready.
        yield* TestClock.adjust("1 second");
        assert.isUndefined(build.pollUnsafe());

        yield* Deferred.succeed(gate, lowTokens);
        yield* Fiber.join(build);
        // A turn started now, the first after boot, gets the saved levels.
        assert.equal(currentAgentBehavior().tokens, "low");
      }),
    ),
  );

  it.effect("gives a process launched at boot the key of its next turn", () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* resetLookups;
        const changes = yield* Queue.unbounded<ServerSettings>();
        yield* Layer.build(
          serviceLayer({
            getProviderPolicy: Effect.yieldNow.pipe(Effect.as(DEFAULT_SERVER_SETTINGS)),
            changes: Stream.fromQueue(changes),
          }),
        );
        // Before the snapshot no rankings were read (null keeps the general
        // rankings rule); every snapshot has a list, even an empty one.
        const atLaunch = instructionsKey();
        yield* Queue.offer(changes, DEFAULT_SERVER_SETTINGS);
        yield* Effect.yieldNow.pipe(Effect.repeat({ times: 10 }));
        assert.equal(instructionsKey(), atLaunch);
      }),
    ),
  );

  it.effect("starts on the defaults when settings are slow, then follows them", () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* resetLookups;
        const gate = yield* Deferred.make<ServerSettings>();
        const build = yield* Layer.build(
          serviceLayer({ getProviderPolicy: Deferred.await(gate), changes: Stream.never }),
        ).pipe(Effect.forkScoped);
        yield* TestClock.adjust("5 seconds");
        yield* Fiber.join(build);
        assert.equal(currentAgentBehavior().tokens, DEFAULT_AGENT_BEHAVIOR.tokens);

        yield* Deferred.succeed(gate, lowTokens);
        yield* Effect.yieldNow.pipe(Effect.repeat({ times: 10 }));
        assert.equal(currentAgentBehavior().tokens, "low");
      }),
    ),
  );

  it.effect("follows later changes when the first settings read fails", () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* resetLookups;
        const changes = yield* Queue.unbounded<ServerSettings>();
        yield* Layer.build(
          serviceLayer({
            getProviderPolicy: Effect.die(new Error("settings unreadable")),
            changes: Stream.fromQueue(changes),
          }),
        );
        yield* Queue.offer(changes, lowTokens);
        yield* Effect.yieldNow.pipe(Effect.repeat({ times: 10 }));
        assert.equal(currentAgentBehavior().tokens, "low");
      }),
    ),
  );
  it.effect("reads the agent levels when a provider secret cannot be read", () => {
    const unreadable = new ServerSecretStore.SecretStoreReadError({
      resource: "provider environment secret",
      cause: PlatformError.systemError({
        _tag: "PermissionDenied",
        module: "FileSystem",
        method: "readFile",
        pathOrDescriptor: "provider environment secret",
      }),
    });
    const settingsLayer = ServerSettingsService.layer.pipe(
      Layer.provide(
        Layer.succeed(
          ServerSecretStore.ServerSecretStore,
          ServerSecretStore.ServerSecretStore.of({
            get: () => Effect.fail(unreadable),
            set: () => Effect.void,
            create: () => Effect.void,
            getOrCreateRandom: () => Effect.succeed(new Uint8Array()),
            remove: () => Effect.void,
          }),
        ),
      ),
      Layer.provideMerge(Layer.fresh(SqlitePersistence.layerMemory)),
      Layer.provideMerge(
        Layer.fresh(ServerConfig.layerTest(process.cwd(), { prefix: "t3-startup-secret-" })),
      ),
      Layer.provideMerge(NodeServices.layer),
    );
    return Effect.scoped(
      Effect.gen(function* () {
        yield* resetLookups;
        const config = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const settings = yield* ServerSettingsService.ServerSettingsService;
        yield* fs.writeFileString(
          config.settingsPath,
          JSON.stringify({
            agentBehavior: { tokens: "low" },
            providerInstances: {
              codex_personal: {
                driver: "codex",
                environment: [
                  { name: "OPENROUTER_API_KEY", value: "", sensitive: true, valueRedacted: true },
                ],
                config: {},
              },
            },
          }),
        );
        // The full read fails on that secret; agent rules must not.
        assert.isTrue(Exit.isFailure(yield* Effect.exit(settings.getSettings)));
        yield* settings.start;
        yield* Layer.build(
          serviceLayerWith(Layer.succeed(ServerSettingsService.ServerSettingsService, settings)),
        );
        assert.equal(currentAgentBehavior().tokens, "low");
      }),
    ).pipe(TestClock.withLive, Effect.provide(settingsLayer));
  });
});
