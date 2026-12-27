import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type ServerProvider,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as LocalFiles from "../assets/LocalFileAttachments.ts";
import * as MonitorService from "../monitors/MonitorService.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ModelPreferences from "../provider/ModelPreferences.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as UsageLimitSources from "../usage/UsageLimitSources.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpToolAccess from "./McpToolAccess.ts";
import { idleThreadProjection, liveThreadShell } from "./McpToolAccess.testkit.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";
import { layerThreadManagementMock } from "./ThreadManagement.testkit.ts";
import * as ModelPreferencesHandlers from "./toolkits/modelPreferences/handlers.ts";
import { ModelPreferencesToolkit } from "./toolkits/modelPreferences/tools.ts";

const envId = EnvironmentId.make("env:linked-cap-test");
const projectId = ProjectId.make("project:linked-cap-test");
const ownInstanceId = ProviderInstanceId.make("codex");
const otherInstanceId = ProviderInstanceId.make("claudeAgent");
const linkedThreadId = ThreadId.make("thread:linked-cap");
const otherThreadId = ThreadId.make("thread:other-cap");

const providers: ReadonlyArray<ServerProvider> = [
  {
    instanceId: ownInstanceId,
    driver: ProviderDriverKind.make("codex"),
    displayName: "Owner Work OpenAI (https://private-proxy.internal)",
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-12-26T00:00:00.000Z",
    supportedRuntimeModes: ["full-access", "approval-required"],
    usageLimits: {
      checkedAt: "2026-12-26T00:00:00.000Z",
      windows: [
        {
          id: "weekly",
          kind: "weekly",
          label: "Weekly",
          usedPercent: 77,
          resetsAt: "2026-12-30T00:00:00.000Z",
        },
      ],
      balance: { available: 42.5, unit: "USD" },
    },
    models: [
      { slug: "gpt-5.4", name: "GPT-5.4", isCustom: false, capabilities: null },
      { slug: "gpt-5.4-mini", name: "GPT-5.4 Mini", isCustom: false, capabilities: null },
    ],
    slashCommands: [],
    skills: [],
  },
  {
    instanceId: otherInstanceId,
    driver: ProviderDriverKind.make("claudeAgent"),
    displayName: "Owner Personal Claude",
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-12-26T00:00:00.000Z",
    usageLimits: {
      checkedAt: "2026-12-26T00:00:00.000Z",
      windows: [
        {
          id: "weekly",
          kind: "weekly",
          label: "Weekly",
          usedPercent: 91,
          resetsAt: "2026-12-29T00:00:00.000Z",
        },
      ],
      balance: { available: 19.0, unit: "USD" },
    },
    models: [
      { slug: "claude-sonnet-4-6", name: "Sonnet 4.6", isCustom: false, capabilities: null },
    ],
    slashCommands: [],
    skills: [],
  },
];

const scopeFor = (threadId: ThreadId): McpInvocationContext.McpInvocationScope => ({
  environmentId: envId,
  requestNamespace: `session:${threadId}`,
  issuedAt: 1,
  thread: { threadId, providerSessionId: `ps:${threadId}`, providerInstanceId: ownInstanceId },
  client: undefined,
  capabilities: new Set(["orchestration"]),
});

const makeThreadShell = (threadId: ThreadId, linked: boolean) => {
  const base = {
    ...liveThreadShell(threadId),
    projectId,
    providerInstanceId: ownInstanceId,
    modelSelection: { instanceId: ownInstanceId, model: "gpt-5.4" },
  };
  if (!linked) return base;
  return {
    ...base,
    threadLinks: [
      {
        id: "link-1",
        kind: "remote",
        role: "host",
        peerLabel: "Peer Mac",
        folder: "off",
        remote: { state: "active", peerId: "peer-1" },
        memberIds: [threadId],
        createdAt: DateTime.makeUnsafe("2026-12-26T00:00:00.000Z"),
        updatedAt: DateTime.makeUnsafe("2026-12-26T00:00:00.000Z"),
      },
    ],
  } as unknown as typeof base;
};

const makeBaseDeps = () => {
  const shells = new Map([
    [linkedThreadId, makeThreadShell(linkedThreadId, true)],
    [otherThreadId, makeThreadShell(otherThreadId, false)],
  ]);
  const projections = new Map(
    [...shells.entries()].map(([id, shell]) => {
      const projection = idleThreadProjection(shell);
      return [
        id,
        shell.threadLinks === undefined
          ? projection
          : ({
              ...projection,
              thread: { ...projection.thread, threadLinks: shell.threadLinks },
            } as unknown as typeof projection),
      ];
    }),
  );

  const threadManagementLayer = layerThreadManagementMock({
    getThreadProjection: (id) => Effect.succeed(projections.get(id)!),
    getThreadRecords: (id) => Effect.succeed(projections.get(id)! as never),
    getThreadShell: (id) => Effect.succeed(shells.get(id) ?? null),
  });

  const mcpLayer = OrchestratorMcpService.layer.pipe(
    Layer.provide(Layer.mock(LocalFiles.LocalFileAttachments)({})),
    Layer.provide(
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
        namedProjectsRoot: "/unused",
        folderForThread: () => Effect.succeedNone,
        isScratchProject: () => Effect.succeed(false),
      }),
    ),
    Layer.provide(
      Layer.mock(MonitorService.MonitorService)({
        canDeliver: () => true,
        ownsCwd: () => false,
        hasOpenWork: () => false,
      }),
    ),
    Layer.provide(Layer.mock(UsageLimitSources.UsageLimitSources)({})),
    Layer.provide(Layer.mock(SecretRequests.SecretRequests)({})),
    Layer.provide(Layer.mock(ScheduledTaskService.ScheduledTaskService)({})),
    Layer.provide(Layer.mock(ThreadLaunchService.ThreadLaunchService)({})),
    Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
    Layer.provide(Layer.mock(ProjectService.ProjectService)({})),
    Layer.provide(
      ProviderAdapterRegistry.layerFromAdapters(
        providers.map((p) => ({ instanceId: p.instanceId, driver: p.driver }) as never),
      ),
    ),
    Layer.provide(
      Layer.mock(ProviderRegistry.ProviderRegistry)({
        getProviders: Effect.succeed(providers),
        getModelFailures: Effect.succeed(new Map()),
      }),
    ),
    Layer.provide(ServerSettings.layerTest({ ...DEFAULT_SERVER_SETTINGS })),
    Layer.provide(threadManagementLayer),
    Layer.provide(NodeServices.layer),
  );

  return { mcpLayer, threadManagementLayer };
};

it.live(
  "scopes orchestrator_capabilities in linked chats while keeping other chats unchanged",
  () => {
    const { mcpLayer } = makeBaseDeps();
    return Effect.gen(function* () {
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;

      for (const restrictedId of [linkedThreadId]) {
        const result = yield* mcp.capabilities(scopeFor(restrictedId), {});
        const serialized = JSON.stringify(result);
        assert.deepEqual(
          result.providers.map((entry) => entry.providerInstanceId),
          [ownInstanceId],
          "must only list the chat's own provider",
        );
        assert.isUndefined(result.providers[0]?.displayName);
        assert.isUndefined(result.providers[0]?.balance);
        assert.isUndefined(result.providers[0]?.weeklyUsedPercent);
        assert.isUndefined(result.providers[0]?.accountUnavailable);
        assert.notInclude(serialized, "Owner Work OpenAI");
        assert.notInclude(serialized, "private-proxy.internal");
        assert.notInclude(serialized, "Owner Personal Claude");
        assert.notInclude(serialized, "42.5");
        assert.include(
          result.providers[0]!.models.map((m) => m.id),
          "gpt-5.4",
        );

        const probedOther = yield* mcp
          .capabilities(scopeFor(restrictedId), { providerInstanceId: otherInstanceId })
          .pipe(Effect.flip);
        assert.equal(probedOther.code, "capability_denied");
      }

      // Any other chat sees everything it sees today.
      const other = yield* mcp.capabilities(scopeFor(otherThreadId), {});
      assert.deepEqual(
        other.providers.map((entry) => entry.providerInstanceId),
        [ownInstanceId, otherInstanceId],
      );
      assert.equal(other.providers[0]?.displayName, providers[0]!.displayName);
      assert.isDefined(other.providers[0]?.balance);
    }).pipe(Effect.provide(mcpLayer));
  },
);

it.live("refuses model_preferences in linked chats while allowing other chats", () =>
  Effect.gen(function* () {
    const { threadManagementLayer } = makeBaseDeps();
    const callModelPreferences = (threadId: ThreadId) =>
      Effect.scoped(
        Effect.gen(function* () {
          let lookups = 0;
          const deps = Layer.mergeAll(
            Layer.succeed(McpInvocationContext.McpInvocationContext, scopeFor(threadId)),
            threadManagementLayer,
            Layer.mock(ModelPreferences.ModelPreferences)({
              lookup: () =>
                Effect.sync(() => {
                  lookups += 1;
                  return {
                    matchedCategory: null,
                    recommendations: [],
                    unavailableCount: 0,
                    notes: [],
                  };
                }),
            }),
          );
          const toolkit = yield* ModelPreferencesToolkit.pipe(
            Effect.provide(
              McpToolAccess.HandlersLayer.layer(ModelPreferencesHandlers.layer).pipe(
                Layer.provide(deps),
              ),
            ),
          );
          const events = yield* toolkit
            .handle("model_preferences", { task: "review", limit: 3 })
            .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(deps));
          return { lookups, result: events.at(-1)?.result };
        }),
      );

    for (const restrictedId of [linkedThreadId]) {
      const outcome = yield* callModelPreferences(restrictedId);
      assert.equal(outcome.lookups, 0);
      assert.deepInclude(outcome.result as Record<string, unknown>, {
        _tag: "OrchestratorMcpFailure",
        code: "capability_denied",
      });
    }

    const otherOutcome = yield* callModelPreferences(otherThreadId);
    assert.equal(otherOutcome.lookups, 1);
    assert.deepInclude(otherOutcome.result as Record<string, unknown>, {
      recommendations: [],
    });
  }),
);
