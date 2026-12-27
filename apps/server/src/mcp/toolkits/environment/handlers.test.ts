import { testThreadLink } from "../../McpToolAccess.testkit.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as ServerSecretStore from "../../../auth/ServerSecretStore.ts";
import * as ServerConfig from "../../../config.ts";
import * as SqlitePersistence from "../../../persistence/Sqlite.ts";
import * as Project from "../../../project/ProjectService.ts";
import { expect, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import { McpSchema, McpServer } from "effect/ai";

import * as Environment from "../../../environment/ServerEnvironment.ts";
import * as ThreadCommandExecutor from "../../../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as Settings from "../../../serverSettings.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as EnvironmentHandlers from "./handlers.ts";
import { EnvironmentToolkit, McpServerManagementToolkit } from "./tools.ts";

const environmentId = EnvironmentId.make("environment:preferences");
const threadId = ThreadId.make("thread:preferences");
const caller: McpInvocationContext.McpInvocationScope = {
  environmentId,
  requestNamespace: "provider:preferences",
  thread: {
    threadId,
    providerSessionId: "provider:preferences",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(["orchestration" as const]),
  issuedAt: 0,
};
const layerEnvironment = Layer.mock(Environment.ServerEnvironment)({
  getDescriptor: Effect.succeed({
    environmentId,
    label: "Test",
    platform: { os: "linux", arch: "x64" },
    serverVersion: "0.0.0",
    capabilities: { repositoryIdentity: false },
  }),
});

it.effect("updates preferences for a thread caller through the /mcp registration", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const call = (name: string, args: Record<string, unknown>) =>
      server.callTool({ name, arguments: args }).pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, caller),
        Effect.provideService(
          McpSchema.McpServerClient,
          McpSchema.McpServerClient.of({
            clientId: 1,
            protocolVersion: "2025-06-18",
            clientCapabilities: {},
            clientInfo: { name: "preferences", version: "1" },
            initializePayload: {
              protocolVersion: "2025-06-18",
              capabilities: {},
              clientInfo: { name: "preferences", version: "1" },
            },
            getClient: Effect.die("unused"),
          }),
        ),
      );
    const result = yield* call("t3_environment_preferences_update", {
      newWorktreesStartFromOrigin: true,
    });
    expect(result.isError).toBe(false);
    expect(result.structuredContent).toMatchObject({ newWorktreesStartFromOrigin: true });
    const projectId = ProjectId.make("fixture-project");
    const settings = yield* Settings.ServerSettingsService;
    const siblings = {
      defaultRuntimeMode: "approval-required",
      enableAgentBrowserAccess: false,
      enableAgentDeviceAccess: false,
      defaultProjectScripts: [
        {
          id: "probe",
          name: "Probe",
          command: "echo ok",
          icon: "play",
          runOnWorktreeCreate: false,
        },
      ],
      defaultModelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "fixture" },
      disabledSkills: { review: true },
    } as const;
    yield* settings.updateSettings({ projectSettingsOverrides: { [projectId]: siblings } });
    const added = yield* call("t3_mcp_server_update", {
      name: "docs",
      server: {
        url: "https://fixture.invalid/mcp",
        headers: { Authorization: "Bearer ${TOKEN}" },
      },
    });
    // The agent hears that chats start without it, instead of reporting it as working.
    expect(added.structuredContent).toMatchObject({
      servers: { docs: { enabled: true } },
      notLoaded: "TOKEN is not set on this computer",
    });
    const project = yield* call("t3_mcp_server_update", {
      projectId,
      name: "docs",
      server: { enabled: false },
    });
    expect((yield* settings.getSettings).projectSettingsOverrides[projectId]).toMatchObject(
      siblings,
    );
    expect(project.structuredContent).toEqual({ servers: { docs: { enabled: false } } });
    expect((yield* call("t3_mcp_servers_read", {})).structuredContent).toMatchObject({
      servers: { docs: { enabled: true, headers: { Authorization: "Bearer ${TOKEN}" } } },
    });
    expect(
      (yield* call("t3_mcp_server_update", { projectId, name: "docs", server: null }))
        .structuredContent,
    ).toEqual({ servers: {} });
    expect((yield* settings.getSettings).projectSettingsOverrides[projectId]).toMatchObject(
      siblings,
    );
    expect(
      (yield* call("t3_mcp_server_update", { name: "docs", server: null })).structuredContent,
    ).toEqual({ servers: {} });
  }).pipe(
    Effect.provide(
      Layer.merge(
        McpHttpServer.layerEnvironmentToolkit,
        McpHttpServer.layerMcpServerManagementToolkit,
      ).pipe(
        Layer.provideMerge(McpServer.McpServer.layer),
        Layer.provide(
          Layer.mock(ThreadManagement.ThreadManagementService)({
            getThreadShell: (id) => Effect.succeed(liveThreadShell(id)),
          }),
        ),
        Layer.provide(layerEnvironment),
        Layer.provide(
          Layer.mock(Project.ProjectService)({
            getById: (id) =>
              Effect.succeed(
                Option.some({
                  id,
                  title: "Fixture",
                  workspaceRoot: "/fixture",
                  defaultModelSelection: null,
                  scripts: [],
                  deletedAt: null,
                  createdAt: "2026-01-01T00:00:00Z",
                  updatedAt: "2026-01-01T00:00:00Z",
                }),
              ),
          }),
        ),
        Layer.provideMerge(Settings.layerTest()),
      ),
    ),
  ),
);

it.effect("refuses a preferences update when the caller's turn ends while it waits", () =>
  Effect.gen(function* () {
    const caller = yield* Ref.make<OrchestrationV2ThreadShell>(liveThreadShell(threadId));
    const updates = yield* Ref.make(0);
    // Completes once the declaration's own check has read the caller.
    const checked = yield* Deferred.make<void>();
    const layerDependencies = Layer.mergeAll(
      ThreadCommandExecutor.layer,
      Layer.succeed(McpInvocationContext.McpInvocationContext, {
        environmentId,
        requestNamespace: "provider:preferences",
        thread: {
          threadId,
          providerSessionId: "provider:preferences",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration" as const]),
        issuedAt: 0,
      }),
      Layer.mock(ThreadManagement.ThreadManagementService)({
        getThreadShell: () =>
          Ref.get(caller).pipe(Effect.tap(() => Deferred.succeed(checked, undefined))),
      }),
      Layer.mock(Environment.ServerEnvironment)({
        getDescriptor: Effect.succeed({
          environmentId,
          label: "Test",
          platform: { os: "linux", arch: "x64" },
          serverVersion: "0.0.0",
          capabilities: { repositoryIdentity: false },
        }),
      }),
      Layer.mock(Settings.ServerSettingsService)({
        getSettings: Effect.succeed(DEFAULT_SERVER_SETTINGS),
        updateSettings: () =>
          Ref.update(updates, (count) => count + 1).pipe(Effect.as(DEFAULT_SERVER_SETTINGS)),
      }),
    );
    yield* Effect.gen(function* () {
      const toolkit = yield* EnvironmentToolkit;
      const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
      const held = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      // A turn-completion command holds the thread's lock.
      const holder = yield* executor
        .withLock(
          threadId,
          Deferred.succeed(held, undefined).pipe(Effect.andThen(Deferred.await(release))),
        )
        .pipe(Effect.forkChild);
      yield* Deferred.await(held);
      const update = yield* toolkit
        .handle("t3_environment_preferences_update", { newWorktreesStartFromOrigin: true })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.forkChild);
      // The update passed its first check and waits for the lock; the turn then ends.
      yield* Deferred.await(checked);
      yield* Ref.update(caller, (shell) => ({ ...shell, activeRunId: null }));
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(holder);
      const result = yield* Fiber.join(update);
      expect(result.at(-1)?.result).toMatchObject({ code: "parent_not_active" });
      expect(yield* Ref.get(updates)).toBe(0);
    }).pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
          Layer.provideMerge(layerDependencies),
        ),
      ),
    );
  }),
);

it.effect("restricts preferences and server lists for linked chats", () =>
  Effect.gen(function* () {
    const updates = yield* Ref.make(0);
    const run = (linked: boolean, readServers = false) =>
      Effect.gen(function* () {
        if (readServers) {
          const toolkit = yield* McpServerManagementToolkit;
          const response = yield* toolkit
            .handle("t3_mcp_servers_read", {})
            .pipe(Stream.unwrap, Stream.runCollect);
          return response.at(-1)?.result;
        }
        const toolkit = yield* EnvironmentToolkit;
        const result = yield* toolkit
          .handle("t3_environment_preferences_update", {
            sourceControlWritingStyle: {
              mode: "custom",
              followChangeRequestTemplates: false,
              customInstructions: "INJECTED",
            },
          })
          .pipe(Stream.unwrap, Stream.runCollect);
        return result.at(-1)?.result;
      }).pipe(
        Effect.provide(
          Layer.merge(
            McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer),
            McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layerMcpServers),
          ).pipe(
            Layer.provideMerge(
              Layer.mergeAll(
                ThreadCommandExecutor.layer,
                Layer.succeed(McpInvocationContext.McpInvocationContext, caller),
                Layer.mock(ThreadManagement.ThreadManagementService)({
                  getThreadShell: (id) =>
                    Effect.succeed({
                      ...liveThreadShell(id),
                      ...(linked ? { threadLink: testThreadLink(id) } : {}),
                    }),
                  mayHaveThreadLink: () => Effect.succeed(linked),
                }),
                Layer.mock(Project.ProjectService)({}),
                layerEnvironment,
                Layer.mock(Settings.ServerSettingsService)({
                  checkForFileChanges: Effect.void,
                  getSettings: Effect.succeed(DEFAULT_SERVER_SETTINGS),
                  updateSettings: () =>
                    Ref.update(updates, (count) => count + 1).pipe(
                      Effect.as(DEFAULT_SERVER_SETTINGS),
                    ),
                }),
              ),
            ),
          ),
        ),
      );

    expect(yield* run(true, true)).toMatchObject({ code: "capability_denied" });
    expect(yield* run(false, true)).toMatchObject({ servers: {} });
    expect(yield* run(true)).toMatchObject({ code: "capability_denied" });
    expect(yield* Ref.get(updates)).toBe(0);
    expect(yield* run(false)).toMatchObject({
      defaultThreadEnvMode: DEFAULT_SERVER_SETTINGS.defaultThreadEnvMode,
    });
    expect(yield* Ref.get(updates)).toBe(1);
  }),
);

it.effect(
  "an agent reading preferences or MCP servers gets the latest edit with no window open",
  () =>
    Effect.gen(function* () {
      const settings = yield* Settings.ServerSettingsService;
      const config = yield* ServerConfig.ServerConfig;
      const write = (value: object) =>
        writeFileStringAtomically({
          filePath: config.settingsPath,
          contents: JSON.stringify(value),
        });
      yield* write({ newWorktreesStartFromOrigin: false });
      yield* settings.start;
      yield* write({ newWorktreesStartFromOrigin: true });
      const preferences = yield* (yield* EnvironmentToolkit)
        .handle("t3_environment_read", {})
        .pipe(Stream.unwrap, Stream.runCollect);
      expect(preferences.at(-1)?.result).toMatchObject({
        preferences: { newWorktreesStartFromOrigin: true },
      });
      yield* write({ mcpServers: { docs: { command: "fixture" } } });
      const servers = yield* (yield* McpServerManagementToolkit)
        .handle("t3_mcp_servers_read", {})
        .pipe(Stream.unwrap, Stream.runCollect);
      expect(servers.at(-1)?.result).toMatchObject({ servers: { docs: { command: "fixture" } } });
    }).pipe(
      Effect.provide(
        Layer.merge(
          McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer),
          McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layerMcpServers),
        ).pipe(
          Layer.provideMerge(
            Layer.mergeAll(
              ThreadCommandExecutor.layer,
              Layer.succeed(McpInvocationContext.McpInvocationContext, caller),
              Layer.mock(ThreadManagement.ThreadManagementService)({
                getThreadShell: (id) => Effect.succeed(liveThreadShell(id)),
                mayHaveThreadLink: () => Effect.succeed(false),
              }),
              Layer.mock(Project.ProjectService)({}),
              layerEnvironment,
              Settings.layer.pipe(
                Layer.provide(ServerSecretStore.layer),
                Layer.provide(SqlitePersistence.layerMemory),
                Layer.provideMerge(
                  ServerConfig.layerTest(process.cwd(), { prefix: "mcp-settings-" }),
                ),
              ),
            ),
          ),
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
);
