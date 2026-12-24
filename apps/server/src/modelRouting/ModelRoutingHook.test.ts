import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import {
  AuthSessionId,
  AuthSettingsWriteScope,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type ServerProvider,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";
import { FetchHttpClient } from "effect/http";
import { assert, describe, expect } from "vite-plus/test";

import * as LocalFiles from "../assets/LocalFileAttachments.ts";
import type { AuthenticatedSession } from "../auth/EnvironmentAuth.ts";
import { makeAutoModelDecider } from "../autoModel/AutoModelDecision.ts";
import * as ServerConfig from "../config.ts";
import type { McpInvocationScope } from "../mcp/McpInvocationContext.ts";
import { idleThreadProjection, liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import * as OrchestratorMcpService from "../mcp/OrchestratorMcpService.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as ApiKeyStore from "../secrets/ApiKeyStore.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as UsageLimitSources from "../usage/UsageLimitSources.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as ModelRoutingHook from "./ModelRoutingHook.ts";
import {
  createModelRoutingHook as createNoopHook,
  nativeDependencies as noopNativeDeps,
} from "./noopExtension.ts";

const claudeId = ProviderInstanceId.make("claudeAgent");
const codexId = ProviderInstanceId.make("codex");
const parentThreadId = ThreadId.make("thread:model-routing-caps");

const scope: McpInvocationScope = {
  environmentId: EnvironmentId.make("env:model-routing-caps"),
  requestNamespace: "session:model-routing-caps",
  thread: {
    threadId: parentThreadId,
    providerSessionId: "session:model-routing-caps",
    providerInstanceId: claudeId,
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
};

const owner: AuthenticatedSession = {
  sessionId: AuthSessionId.make("owner"),
  subject: "one-time-token",
  method: "browser-session-cookie",
  scopes: [AuthSettingsWriteScope],
};

const testProviders: ReadonlyArray<ServerProvider> = [
  {
    instanceId: claudeId,
    driver: ProviderDriverKind.make("claudeAgent"),
    displayName: "Claude",
    enabled: true,
    installed: true,
    version: "2.1.301",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-12-20T04:55:00.000Z",
    models: [
      {
        slug: "claude-opus-5-5",
        name: "Claude Opus 5.5",
        isCustom: false,
        isDefault: true,
        capabilities: { optionDescriptors: [] },
      },
    ],
    slashCommands: [],
    skills: [],
  },
  {
    instanceId: codexId,
    driver: ProviderDriverKind.make("codex"),
    displayName: "Codex",
    enabled: true,
    installed: true,
    version: "0.159.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-12-20T04:55:00.000Z",
    models: [
      {
        slug: "gpt-6.3-astra",
        name: "GPT-6.3 Astra",
        isCustom: false,
        isDefault: true,
        capabilities: { optionDescriptors: [] },
      },
    ],
    slashCommands: [],
    skills: [],
  },
];

function makeCapabilitiesLayer(
  providers: ReadonlyArray<ServerProvider>,
  hook: ModelRoutingHook.ModelRoutingHookShape | null,
) {
  const parentProjection = idleThreadProjection(liveThreadShell(parentThreadId));
  const baseDeps = Layer.mergeAll(
    NodeServices.layer,
    ServerConfig.layerTest("/tmp", { prefix: "t3-model-routing-caps-" }).pipe(
      Layer.provide(NodeServices.layer),
    ),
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
  );
  const hookLayer =
    hook === null ? Layer.empty : Layer.succeed(ModelRoutingHook.ModelRoutingHook, hook);

  return OrchestratorMcpService.layer.pipe(
    Layer.provide(hookLayer),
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
    Layer.provide(baseDeps),
  );
}

describe("ModelRoutingHook", () => {
  it.effect("default noop extension stays inactive with no native dependencies", () =>
    Effect.gen(function* () {
      const hook = yield* createNoopHook({ stateDir: "/tmp" });
      expect(hook.enabled).toBe(false);
      expect(noopNativeDeps).toEqual({});
      expect(
        yield* hook.suggest({
          prompt: "Review this pull request diff",
          sessionKind: "subagent",
          providers: testProviders,
        }),
      ).toBeNull();
    }),
  );

  it.effect(
    "leaves orchestrator_capabilities byte-identical when absent or without task, and attaches routerPick when active",
    () =>
      Effect.gen(function* () {
        const seenInputs: ModelRoutingHook.ModelRoutingSuggestInput[] = [];
        const stubHook: ModelRoutingHook.ModelRoutingHookShape = {
          enabled: true,
          suggest: (input) =>
            Effect.sync(() => {
              seenInputs.push(input);
              return {
                routerPick:
                  "Default unless user named one: claudeAgent/claude-opus-5-5 high — review (78%)",
                recommendationId: "rp_1_test",
                domain: "review",
                latencyMs: 3.5,
              };
            }),
          shadowAutoDecision: () => Effect.void,
        };

        const absentNoTask = yield* Effect.gen(function* () {
          const svc = yield* OrchestratorMcpService.OrchestratorMcpService;
          return yield* svc.capabilities(scope);
        }).pipe(Effect.provide(makeCapabilitiesLayer(testProviders, null)));

        const absentWithTask = yield* Effect.gen(function* () {
          const svc = yield* OrchestratorMcpService.OrchestratorMcpService;
          return yield* svc.capabilities(scope, { task: "Review this pull request diff" });
        }).pipe(Effect.provide(makeCapabilitiesLayer(testProviders, null)));

        const activeNoTask = yield* Effect.gen(function* () {
          const svc = yield* OrchestratorMcpService.OrchestratorMcpService;
          return yield* svc.capabilities(scope);
        }).pipe(Effect.provide(makeCapabilitiesLayer(testProviders, stubHook)));

        assert.strictEqual(JSON.stringify(absentWithTask), JSON.stringify(absentNoTask));
        assert.strictEqual(JSON.stringify(activeNoTask), JSON.stringify(absentNoTask));
        assert.isUndefined(absentWithTask.routerPick);
        expect(seenInputs).toHaveLength(0);

        const activeWithTask = yield* Effect.gen(function* () {
          const svc = yield* OrchestratorMcpService.OrchestratorMcpService;
          return yield* svc.capabilities(scope, {
            task: "Review this pull request diff",
            taskKind: "review",
          });
        }).pipe(Effect.provide(makeCapabilitiesLayer(testProviders, stubHook)));

        expect(seenInputs).toHaveLength(1);
        expect(seenInputs[0]!.sessionKind).toBe("subagent");
        expect(seenInputs[0]!.taskKind).toBe("review");
        expect(activeWithTask.routerPick).toBe(
          "Default unless user named one: claudeAgent/claude-opus-5-5 high — review (78%)",
        );
        expect(activeWithTask.routerPick).not.toContain("\n");

        // When the inactive/default hook is provided (as in the public build without the router),
        // routerPick stays completely absent even when `task` is supplied.
        const inactiveWithTask = yield* Effect.gen(function* () {
          const svc = yield* OrchestratorMcpService.OrchestratorMcpService;
          return yield* svc.capabilities(scope, {
            task: "Review this pull request diff",
            taskKind: "review",
          });
        }).pipe(
          Effect.provide(
            makeCapabilitiesLayer(testProviders, yield* createNoopHook({ stateDir: "/tmp" })),
          ),
        );
        assert.isUndefined(inactiveWithTask.routerPick);
        assert.strictEqual(JSON.stringify(inactiveWithTask), JSON.stringify(absentNoTask));
      }),
  );

  it.effect("answers a job with only its pick and backup, and the whole list on request", () =>
    Effect.gen(function* () {
      // The owner's app lists about 30 providers; a pick must not cost all of them.
      const many: ReadonlyArray<ServerProvider> = [
        ...testProviders.map((provider) => ({
          ...provider,
          usageLimits: {
            checkedAt: "2026-12-20T04:55:00.000Z",
            windows: [
              { id: "weekly", kind: "weekly" as const, label: "Weekly", usedPercent: 41.6 },
            ],
          },
        })),
        ...Array.from({ length: 28 }, (_, index) => ({
          ...testProviders[1]!,
          instanceId: ProviderInstanceId.make(`codex_${index + 2}`),
          models: Array.from({ length: 6 }, (_unused, model) => ({
            ...testProviders[1]!.models[0]!,
            slug: `gpt-${index}.${model}-astra`,
          })),
        })),
      ];
      const hook: ModelRoutingHook.ModelRoutingHookShape = {
        enabled: true,
        suggest: () =>
          Effect.succeed({
            routerPick: "claudeAgent/claude-opus-5-5 high; backup codex/gpt-6.3-astra xhigh",
            routes: [
              { instanceId: claudeId, model: "claude-opus-5-5" },
              { instanceId: codexId, model: "gpt-6.3-astra" },
            ],
            domain: "coding",
            latencyMs: 3,
          }),
        shadowAutoDecision: () => Effect.void,
      };
      const ask = (
        input: Parameters<
          OrchestratorMcpService.OrchestratorMcpService["Service"]["capabilities"]
        >[1],
      ) =>
        Effect.gen(function* () {
          const svc = yield* OrchestratorMcpService.OrchestratorMcpService;
          return yield* svc.capabilities(scope, input);
        }).pipe(Effect.provide(makeCapabilitiesLayer(many, hook)));

      const picked = yield* ask({ task: "Rewrite the sync engine" });
      expect(picked.providers.map(({ providerInstanceId }) => providerInstanceId)).toEqual([
        claudeId,
        codexId,
      ]);
      expect(picked.providers.map(({ weeklyUsedPercent }) => weeklyUsedPercent)).toEqual([42, 42]);
      expect(picked.more).toContain("Omit task");

      const all = yield* ask({});
      expect(all.providers).toHaveLength(30);
      expect(all.more).toBeUndefined();
      expect(all.providers[0]!.weeklyUsedPercent).toBeUndefined();
      expect(JSON.stringify(picked.providers).length).toBeLessThan(
        JSON.stringify(all.providers).length / 5,
      );

      // Naming a provider still lists that provider in full.
      const named = yield* ask({
        task: "Rewrite the sync engine",
        providerInstanceId: ProviderInstanceId.make("codex_4"),
      });
      expect(named.providers.map(({ providerInstanceId }) => providerInstanceId)).toEqual([
        "codex_4",
      ]);
      expect(named.more).toBeUndefined();
    }),
  );

  it.effect("omits routerPick when suggestion exceeds the 1.5s deadline or fails", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const slowHook: ModelRoutingHook.ModelRoutingHookShape = {
        enabled: true,
        suggest: () =>
          Effect.sync(() => {
            Deferred.doneUnsafe(started, Exit.void);
          }).pipe(Effect.andThen(Effect.never)),
        shadowAutoDecision: () => Effect.void,
      };

      const fiber = yield* Effect.gen(function* () {
        const svc = yield* OrchestratorMcpService.OrchestratorMcpService;
        return yield* svc.capabilities(scope, { task: "Review this pull request diff" });
      }).pipe(Effect.provide(makeCapabilitiesLayer(testProviders, slowHook)), Effect.forkChild);

      yield* Deferred.await(started);
      yield* TestClock.adjust("1500 millis");
      const timedOut = yield* Fiber.join(fiber);
      expect(timedOut.routerPick).toBeUndefined();

      const dyingHook: ModelRoutingHook.ModelRoutingHookShape = {
        enabled: true,
        suggest: () => Effect.die("simulated routing defect"),
        shadowAutoDecision: () => Effect.void,
      };
      const degraded = yield* Effect.gen(function* () {
        const svc = yield* OrchestratorMcpService.OrchestratorMcpService;
        return yield* svc.capabilities(scope, { task: "Review this pull request diff" });
      }).pipe(Effect.provide(makeCapabilitiesLayer(testProviders, dyingHook)));
      expect(degraded.routerPick).toBeUndefined();
    }),
  );

  it.effect("notifies an active hook from AutoModelDecision without altering the decision", () =>
    Effect.gen(function* () {
      const seen: ModelRoutingHook.ModelRoutingShadowInput[] = [];
      const answerBody =
        '{"answers":{"need":{"type":"choice","choice":"power","probabilities":{"quick":0.12,"power":0.88}}}}';
      const fakeFetch = (async () => new Response(answerBody)) as typeof globalThis.fetch;
      const keysLayer = Layer.mock(ApiKeyStore.ApiKeyStore)({
        shared: (name) =>
          Effect.succeed(name === "OPENROUTER_API_KEY" ? Redacted.make("secret-key") : undefined),
      });

      const activeDecision = yield* Effect.gen(function* () {
        const decide = makeAutoModelDecider();
        return yield* decide(
          owner,
          { text: "Debug deadlock in worker pool", attachmentCount: 0 },
          { autoModelDecision: true },
        );
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            keysLayer,
            Layer.succeed(ModelRoutingHook.ModelRoutingHook, {
              enabled: true,
              suggest: () => Effect.succeed(null),
              shadowAutoDecision: (input) =>
                Effect.sync(() => {
                  seen.push(input);
                }),
            }),
          ),
        ),
        Effect.provideService(FetchHttpClient.Fetch, fakeFetch),
      );

      expect(activeDecision).toEqual({ quick: 0.12, model: "perplexity/pplx-decider-v1.3:free" });
      expect(seen).toEqual([
        {
          text: "Debug deadlock in worker pool",
          attachmentCount: 0,
          autoDecision: { quick: 0.12, model: "perplexity/pplx-decider-v1.3:free" },
        },
      ]);

      // Without a hook, AutoModelDecision returns the exact same result.
      const absentDecision = yield* Effect.gen(function* () {
        const decide = makeAutoModelDecider();
        return yield* decide(
          owner,
          { text: "Debug deadlock in worker pool", attachmentCount: 0 },
          { autoModelDecision: true },
        );
      }).pipe(Effect.provide(keysLayer), Effect.provideService(FetchHttpClient.Fetch, fakeFetch));
      expect(absentDecision).toEqual(activeDecision);
    }),
  );
});
