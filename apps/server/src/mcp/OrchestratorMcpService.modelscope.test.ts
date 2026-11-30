import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import {
  EnvironmentId,
  MODELSCOPE_FIXED_QWEN4_MAX_DISPLAY_NAME,
  MODELSCOPE_FIXED_QWEN4_MAX_MODEL_ID,
  MODELSCOPE_QWEN_DISPLAY_NAME,
  MODELSCOPE_QWEN_INSTANCE_ID,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type ServerProvider,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { assert, describe } from "vite-plus/test";

import * as LocalFiles from "../assets/LocalFileAttachments.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as UsageLimitSources from "../usage/UsageLimitSources.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import type { McpInvocationScope } from "./McpInvocationContext.ts";
import { idleThreadProjection, liveThreadShell } from "./McpToolAccess.testkit.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";

const codexInstanceId = ProviderInstanceId.make("codex");
const parentThreadId = ThreadId.make("thread:modelscope-caps");

const scope: McpInvocationScope = {
  environmentId: EnvironmentId.make("env:modelscope-caps"),
  requestNamespace: "session:modelscope-caps",
  thread: {
    threadId: parentThreadId,
    providerSessionId: "session:modelscope-caps",
    providerInstanceId: codexInstanceId,
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
};

const codexProvider: ServerProvider = {
  instanceId: codexInstanceId,
  driver: ProviderDriverKind.make("codex"),
  displayName: "Codex",
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-11-30T00:00:00.000Z",
  models: [
    {
      slug: "gpt-5.4",
      name: "GPT-5.4",
      isCustom: false,
      isDefault: true,
      capabilities: { optionDescriptors: [] },
    },
  ],
  slashCommands: [],
  skills: [],
};

const runCapabilities = (providers: ReadonlyArray<ServerProvider>) => {
  const parentProjection = idleThreadProjection(liveThreadShell(parentThreadId));
  const layer = OrchestratorMcpService.layer.pipe(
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
    Layer.provide(
      Layer.mergeAll(
        NodeServices.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          mayHaveThreadLink: () => Effect.succeed(false),
          getThreadRecords: () => Effect.succeed(parentProjection),
        }),
        ServerSettings.layerTest(),
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed(providers),
          getModelFailures: Effect.succeed(new Map()),
        }),
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
          list: () => Effect.succeed(providers.map((provider) => provider.instanceId)),
        }),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      ),
    ),
  );
  return Effect.gen(function* () {
    const service = yield* OrchestratorMcpService.OrchestratorMcpService;
    return yield* service.capabilities(scope);
  }).pipe(Effect.provide(layer));
};

describe("OrchestratorMcpService ModelScope capabilities", () => {
  it.effect(
    "is byte-identical to base without a ModelScope key and reports compact balance once configured",
    () =>
      Effect.gen(function* () {
        const unconfiguredModelScope: ServerProvider = {
          instanceId: ProviderInstanceId.make(MODELSCOPE_QWEN_INSTANCE_ID),
          driver: ProviderDriverKind.make("acpRegistry"),
          displayName: MODELSCOPE_QWEN_DISPLAY_NAME,
          enabled: true,
          installed: true,
          version: "0.28.7",
          status: "warning",
          auth: { status: "unauthenticated" },
          checkedAt: "2026-11-30T00:00:00.000Z",
          models: [],
          slashCommands: [],
          skills: [],
          trainsOnContent: true,
          hideLimitRing: true,
        };

        const base = yield* runCapabilities([codexProvider]);
        const withUnconfigured = yield* runCapabilities([codexProvider, unconfiguredModelScope]);
        assert.strictEqual(JSON.stringify(withUnconfigured), JSON.stringify(base));

        const configuredModelScope: ServerProvider = {
          ...unconfiguredModelScope,
          status: "ready",
          auth: { status: "authenticated" },
          models: [
            {
              slug: `${MODELSCOPE_FIXED_QWEN4_MAX_MODEL_ID}(openai)`,
              name: MODELSCOPE_FIXED_QWEN4_MAX_DISPLAY_NAME,
              isCustom: false,
              isDefault: true,
              capabilities: { optionDescriptors: [], imageInput: true },
            },
          ],
          usageLimits: {
            checkedAt: "2026-11-30T00:00:00.000Z",
            windows: [],
            balance: { available: 6200, unit: "magicubes", label: "Magicubes" },
          },
        };

        const withBalance = yield* runCapabilities([codexProvider, configuredModelScope]);
        assert.isUndefined(withBalance.providers[0]?.balance);
        assert.strictEqual(withBalance.providers[1]?.balance, "6200 magicubes");
        assert.strictEqual(withBalance.providers[1]?.dataUse, "trains on what it is sent");
      }),
  );
});
