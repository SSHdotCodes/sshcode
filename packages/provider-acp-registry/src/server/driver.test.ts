// @effect-diagnostics nodeBuiltinImport:off -- Tests exercise the Node server with local fixtures.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AcpRegistryOperationError,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { toCustomModelSetting } from "@t3tools/shared/model";
import { AcpRegistrySettings } from "../settings.ts";
import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import * as AcpRegistryRuntimeCoordinator from "./AcpRegistryRuntimeCoordinator.ts";
import * as AcpRegistrySupport from "./AcpRegistrySupport.ts";
import {
  AcpRegistryDriver,
  acpRegistrySnapshotReadiness,
  applyAcpRegistryAvailableCommands,
  applyAcpRegistryLiveConfiguration,
  buildCheckedAcpRegistrySnapshot,
  checkAcpRegistryProviderReadiness,
  awaitsRegistryDownload,
  checkAcpRegistryProviderStatus,
} from "./driver.ts";
import { makeAcpRegistryLearnedModelOptions } from "./learnedModelOptions.ts";
import { normalizeAcpRegistryLiveConfiguration } from "./probe.ts";

const decodeSettings = Schema.decodeSync(AcpRegistrySettings);
const identity = {
  instanceId: ProviderInstanceId.make("acpRegistry_test"),
  displayName: "Test ACP",
  accentColor: undefined,
  continuationKey: "acpRegistry:instance:acpRegistry_test",
};
const noSessionManagement = {
  canList: false,
  canLoad: false,
  canResume: false,
  canLogout: false,
  canDelete: false,
  canConfigureProviders: false,
} as const;

function catalogWithInspection(
  inspection: AcpRegistrySupport.AcpRegistryInspection,
): AcpRegistrySupport.AcpRegistryCatalog["Service"] {
  return {
    search: () => Effect.die("unused search"),
    prepare: () => Effect.die("unused prepare"),
    inspect: () => Effect.succeed(inspection),
    resolve: () => Effect.die("unused resolve"),
    maintenance: () => Effect.die("unused maintenance"),
    pruneManagedVersions: () => Effect.die("unused"),
    uninstallManagedBinary: () => Effect.die("unused uninstall"),
  };
}

describe("acpRegistrySnapshotReadiness", () => {
  it("keeps the custom model display name and options saved by the Settings editor", () => {
    const fastMode = { id: "fast", label: "Fast mode", type: "boolean" } as const;
    const snapshot = buildCheckedAcpRegistrySnapshot({
      ...identity,
      settings: decodeSettings({
        agentId: "test-agent",
        customModels: [
          toCustomModelSetting({
            slug: "gateway/my-model",
            name: "My model",
            capabilities: { optionDescriptors: [fastMode] },
          }),
        ],
      }),
      checkedAt: "2026-08-13T10:00:00.000Z",
      inspection: { status: "ready", agentId: "test-agent", version: "1.0.0", distribution: "npx" },
    });
    const model = snapshot.models.find((entry) => entry.slug === "gateway/my-model");
    expect(model?.name).toBe("My model");
    expect(model?.capabilities?.optionDescriptors).toEqual([fastMode]);
  });

  it("treats a live empty command advertisement as an authoritative replacement", () => {
    const provider = buildCheckedAcpRegistrySnapshot({
      ...identity,
      settings: decodeSettings({ agentId: "test-agent" }),
      checkedAt: "2026-08-13T10:00:00.000Z",
      inspection: {
        status: "ready",
        agentId: "test-agent",
        version: "1.0.0",
        distribution: "npx",
        documentationUrl: "https://example.test/agent/setup",
      },
      probe: {
        probe: {
          instanceId: identity.instanceId,
          ready: true,
          icon: null,
          authMethods: [],
          models: [],
          currentModelId: null,
          configOptions: [],
          sessionManagement: noSessionManagement,
        },
        slashCommands: [{ name: "stale" }],
        skills: [{ name: "stale-skill", path: "stale", enabled: true }],
      },
    });

    const replaced = applyAcpRegistryAvailableCommands(
      provider,
      Option.some({ slashCommands: [], skills: [] }),
    );
    expect(replaced.slashCommands).toEqual([]);
    expect(replaced.skills).toEqual([]);
    expect(applyAcpRegistryAvailableCommands(provider, Option.none()).slashCommands).toEqual([
      { name: "stale" },
    ]);
    expect(provider.iconUrl).toBe(
      "https://cdn.agentclientprotocol.com/registry/v1/latest/test-agent.svg",
    );
    expect(provider.setup).toMatchObject({
      canAuthenticate: false,
      documentationUrl: "https://example.test/agent/setup",
    });
  });

  it("keeps authentication unknown when an agent permits a discovery session before sign-in", () => {
    const snapshot = buildCheckedAcpRegistrySnapshot({
      ...identity,
      settings: decodeSettings({ agentId: "test-agent" }),
      checkedAt: "2026-08-13T10:00:00.000Z",
      inspection: {
        status: "ready",
        agentId: "test-agent",
        version: "1.0.0",
        distribution: "binary",
      },
      probe: {
        probe: {
          instanceId: identity.instanceId,
          ready: true,
          icon: null,
          authMethods: [{ id: "browser", name: "Browser", description: null, type: "agent" }],
          models: [],
          currentModelId: null,
          configOptions: [],
          sessionManagement: noSessionManagement,
        },
        slashCommands: [],
        skills: [],
      },
    });
    expect(snapshot.auth.status).toBe("unknown");
    expect(snapshot.setup?.canAuthenticate).toBe(true);
    expect(
      applyAcpRegistryLiveConfiguration(
        snapshot,
        { models: [], currentModelId: null, configOptions: [] },
        [],
      ).auth.status,
    ).toBe("unknown");
  });

  it("keeps the agent's own default model while a session runs on another one", () => {
    const models = ["own", "chosen"].map((id) => ({ id, name: id, description: null }));
    const provider = buildCheckedAcpRegistrySnapshot({
      ...identity,
      settings: decodeSettings({ agentId: "test-agent" }),
      checkedAt: "2026-08-13T10:00:00.000Z",
      inspection: {
        status: "ready",
        agentId: "test-agent",
        version: "1.0.0",
        distribution: "npx",
      },
      probe: {
        probe: {
          instanceId: identity.instanceId,
          ready: true,
          icon: null,
          authMethods: [],
          models,
          currentModelId: "own",
          configOptions: [],
          sessionManagement: noSessionManagement,
        },
        slashCommands: [],
        skills: [],
      },
    });
    const defaultAfter = (sessionModels: typeof models) =>
      applyAcpRegistryLiveConfiguration(
        provider,
        { models: sessionModels, currentModelId: "chosen", configOptions: [] },
        [],
      )
        .models.filter((model) => model.isDefault)
        .map((model) => model.slug);

    expect(defaultAfter(models)).toEqual(["own"]);
    // A default the agent no longer offers gives way to the model in use.
    expect(defaultAfter(models.slice(1))).toEqual(["chosen"]);
  });

  it("keeps the agent's own effort and mode while a session runs on other ones", () => {
    const options = (effort: string, mode: string, efforts = ["medium", "max"]) => [
      {
        id: "effort",
        label: "Effort",
        type: "select" as const,
        role: "reasoning" as const,
        options: efforts.map((id) => ({ id, label: id })),
        currentValue: effort,
      },
      {
        id: "mode",
        label: "Mode",
        type: "select" as const,
        options: ["ask", "auto"].map((id) => ({ id, label: id })),
        currentValue: mode,
      },
    ];
    const models = [{ id: "own", name: "own", description: null }];
    const provider = buildCheckedAcpRegistrySnapshot({
      ...identity,
      settings: decodeSettings({ agentId: "test-agent" }),
      checkedAt: "2026-08-13T10:00:00.000Z",
      inspection: { status: "ready", agentId: "test-agent", version: "1.0.0", distribution: "npx" },
      probe: {
        probe: {
          instanceId: identity.instanceId,
          ready: true,
          icon: null,
          authMethods: [],
          models,
          currentModelId: "own",
          configOptions: options("medium", "ask"),
          sessionManagement: noSessionManagement,
        },
        slashCommands: [],
        skills: [],
      },
    });
    const valuesAfter = (configOptions: ReturnType<typeof options>) =>
      applyAcpRegistryLiveConfiguration(
        provider,
        { models, currentModelId: "own", configOptions, modelOptionIds: ["effort"] },
        [],
      ).models[0]?.capabilities?.optionDescriptors?.map((option) => option.currentValue);

    // A subagent that runs on "max" must not make "max" the effort of the next new chat.
    expect(valuesAfter(options("max", "auto"))).toEqual(["medium", "ask"]);
    // A level the agent no longer offers gives way to the one in use.
    expect(valuesAfter(options("max", "ask", ["max"]))).toEqual(["max", "ask"]);
  });

  it("overlays live configuration without dropping probe-owned session capabilities", () => {
    const provider = buildCheckedAcpRegistrySnapshot({
      ...identity,
      settings: decodeSettings({ agentId: "test-agent" }),
      checkedAt: "2026-08-13T10:00:00.000Z",
      inspection: {
        status: "ready",
        agentId: "test-agent",
        version: "1.0.0",
        distribution: "npx",
      },
      probe: {
        probe: {
          instanceId: identity.instanceId,
          ready: true,
          icon: null,
          authMethods: [],
          models: [{ id: "probe-model", name: "Probe model", description: null }],
          currentModelId: "probe-model",
          configOptions: [],
          sessionManagement: {
            canList: true,
            canLoad: true,
            canResume: true,
            canLogout: true,
            canDelete: true,
            canConfigureProviders: true,
          },
        },
        slashCommands: [],
        skills: [],
      },
    });

    expect(
      applyAcpRegistryLiveConfiguration(
        provider,
        {
          models: [{ id: "live-model", name: "Live model", description: null }],
          currentModelId: "live-model",
          configOptions: [],
        },
        [],
      ),
    ).toMatchObject({
      auth: { status: "unknown", canLogout: true },
      nativeSessions: { canList: true, canLoad: true, canResume: true },
      models: [{ slug: "live-model", isDefault: true }],
    });
    expect(
      applyAcpRegistryLiveConfiguration(
        provider,
        { models: [], currentModelId: null, configOptions: [] },
        [],
      ).models,
    ).toEqual(provider.models);

    const liveOptions = [
      {
        id: "effort",
        label: "Effort",
        type: "select" as const,
        options: [{ id: "high", label: "High" }],
        currentValue: "high",
      },
    ];
    expect(
      applyAcpRegistryLiveConfiguration(
        provider,
        { models: [], currentModelId: null, configOptions: liveOptions },
        [],
      ).models,
    ).toMatchObject([
      {
        slug: "probe-model",
        isDefault: true,
        capabilities: { optionDescriptors: [{ id: "effort", currentValue: "high" }] },
      },
    ]);
  });

  it("keeps a model a '!' entry names even when another entry hides its kind", () => {
    const models = [
      { id: "swe-2-high", name: "SWE-2", description: null },
      {
        id: "fusion-claude-opus-5-5-medium-sidekick-swe-2-medium",
        name: "Fusion (A)",
        description: null,
      },
      { id: "fusion-gpt-6-sol-high-sidekick-swe-2-medium", name: "Fusion (B)", description: null },
    ];
    const probed = buildCheckedAcpRegistrySnapshot({
      ...identity,
      settings: decodeSettings({
        agentId: "devin",
        hiddenModelPrefixes: [
          "fusion-",
          "!fusion-claude-opus-5-5-medium-sidekick-swe-2-medium",
          "!",
        ],
      }),
      checkedAt: "2026-11-19T01:00:00.000Z",
      inspection: {
        status: "ready",
        agentId: "devin",
        version: "3000.1.0",
        distribution: "binary",
      },
      probe: {
        probe: {
          instanceId: identity.instanceId,
          ready: true,
          icon: null,
          authMethods: [],
          models,
          currentModelId: "swe-2-high",
          configOptions: [],
          sessionManagement: noSessionManagement,
        },
        slashCommands: [],
        skills: [],
      },
    });
    expect(probed.models.map((model) => model.slug)).toEqual([
      "swe-2-high",
      "fusion-claude-opus-5-5-medium-sidekick-swe-2-medium",
    ]);
  });

  it("keeps the registry icon and applies hidden model prefixes for a local command", () => {
    const iconUrl = "https://cdn.agentclientprotocol.com/registry/v1/latest/test-agent.svg";
    const models = [
      { id: "anthropic:claude-opus", name: "Claude Opus", description: null },
      { id: "custom:openrouter:glm", name: "GLM", description: null },
    ];
    const probed = buildCheckedAcpRegistrySnapshot({
      ...identity,
      settings: decodeSettings({
        source: "local",
        agentId: "test-agent",
        registryIconUrl: iconUrl,
        hiddenModelPrefixes: ["anthropic:", ""],
      }),
      checkedAt: "2026-08-13T10:00:00.000Z",
      inspection: { status: "ready", agentId: "test-agent", version: "1.0.0", distribution: "npx" },
      probe: {
        probe: {
          instanceId: identity.instanceId,
          ready: true,
          icon: null,
          authMethods: [],
          models,
          currentModelId: "anthropic:claude-opus",
          configOptions: [],
          sessionManagement: {
            canList: false,
            canLoad: false,
            canResume: false,
            canLogout: false,
            canDelete: false,
            canConfigureProviders: false,
          },
        },
        slashCommands: [],
        skills: [],
      },
    });
    expect(probed.iconUrl).toBe(iconUrl);
    expect(probed.models.map((model) => model.slug)).toEqual(["custom:openrouter:glm"]);
    // A session that reports the full list again does not bring them back.
    expect(
      applyAcpRegistryLiveConfiguration(
        probed,
        { models, currentModelId: "custom:openrouter:glm", configOptions: [] },
        [],
        probed.models,
        ["anthropic:"],
      ).models.map((model) => model.slug),
    ).toEqual(["custom:openrouter:glm"]);
    // Without the setting every advertised model is offered.
    expect(
      applyAcpRegistryLiveConfiguration(
        probed,
        { models, currentModelId: "custom:openrouter:glm", configOptions: [] },
        [],
      ).models.map((model) => model.slug),
    ).toEqual(["anthropic:claude-opus", "custom:openrouter:glm"]);
    // Hiding everything the agent offers leaves nothing to pick, not a "Default" that
    // would run the hidden model.
    expect(
      applyAcpRegistryLiveConfiguration(
        probed,
        {
          models: [models[0]!],
          currentModelId: "anthropic:claude-opus",
          configOptions: [],
        },
        [],
        [],
        ["anthropic:"],
      ).models,
    ).toEqual([]);
  });

  it("keeps model-specific session options on the model that reported them", () => {
    const provider = buildCheckedAcpRegistrySnapshot({
      ...identity,
      settings: decodeSettings({ agentId: "test-agent" }),
      checkedAt: "2026-08-13T10:00:00.000Z",
      inspection: { status: "ready", agentId: "test-agent", version: "1.0.0", distribution: "npx" },
    });
    const effort = {
      id: "effort",
      label: "Effort",
      type: "select" as const,
      options: [{ id: "high", label: "High" }],
      currentValue: "high",
    };
    const sharedMode = {
      id: "mode",
      label: "Mode",
      type: "select" as const,
      options: [{ id: "ask", label: "Ask" }],
      currentValue: "ask",
    };
    const twoModelList = [
      { id: "glm", name: "GLM", description: null },
      { id: "opus", name: "Opus", description: null },
    ];
    const afterGlm = applyAcpRegistryLiveConfiguration(
      provider,
      {
        models: twoModelList,
        currentModelId: "glm",
        configOptions: [effort, sharedMode],
        modelOptionIds: ["effort"],
      },
      [],
    );
    expect(afterGlm.models.find((model) => model.slug === "glm")).toMatchObject({
      capabilities: { optionDescriptors: [{ id: "effort" }, { id: "mode" }] },
    });
    expect(
      afterGlm.models.find((model) => model.slug === "opus")?.capabilities?.optionDescriptors ?? [],
    ).toEqual([sharedMode]);
    // A later session on another model keeps the options learned for this one.
    const afterOpus = applyAcpRegistryLiveConfiguration(
      afterGlm,
      {
        models: twoModelList,
        currentModelId: "opus",
        configOptions: [{ ...effort, id: "thinking" }, sharedMode],
        modelOptionIds: ["thinking"],
      },
      [],
    ).models;
    expect(afterOpus.find((model) => model.slug === "glm")).toMatchObject({
      capabilities: { optionDescriptors: [{ id: "mode" }, { id: "effort" }] },
    });
    expect(afterOpus.find((model) => model.slug === "opus")).toMatchObject({
      capabilities: { optionDescriptors: [{ id: "thinking" }, { id: "mode" }] },
    });

    // Other models take the levels they advertise in `_meta`.
    const thoughtLevel = {
      id: "effort",
      name: "Effort",
      category: "thought_level",
      type: "select" as const,
      currentValue: "high",
      options: [{ value: "high", name: "High" }],
    };
    const advertised = applyAcpRegistryLiveConfiguration(
      provider,
      normalizeAcpRegistryLiveConfiguration([thoughtLevel], undefined, {
        currentModelId: "opus",
        availableModels: [
          { modelId: "opus", name: "Opus" },
          {
            modelId: "haiku",
            name: "Haiku",
            _meta: { reasoningEfforts: [{ value: "low", label: "Low" }], reasoningEffort: "low" },
          },
          { modelId: "glm", name: "GLM", _meta: { supportsReasoningEffort: false } },
        ],
      }),
      [],
    ).models.map((model) => model.capabilities?.optionDescriptors ?? []);
    expect(advertised).toEqual([
      [{ ...effort, role: "reasoning" }],
      [
        {
          ...effort,
          role: "reasoning",
          options: [{ id: "low", label: "Low" }],
          currentValue: "low",
        },
      ],
      [],
    ]);
  });

  it("gives each model the options the probe read for it, and none when it has none", () => {
    const provider = buildCheckedAcpRegistrySnapshot({
      ...identity,
      settings: decodeSettings({ agentId: "test-agent" }),
      checkedAt: "2026-11-18T10:00:00.000Z",
      inspection: { status: "ready", agentId: "test-agent", version: "1.0.0", distribution: "npx" },
    });
    const level = (values: ReadonlyArray<string>) => ({
      id: "thought_level",
      label: "Thinking",
      type: "select" as const,
      role: "reasoning" as const,
      options: values.map((id) => ({ id, label: id })),
      currentValue: values[0]!,
    });
    const mode = {
      id: "mode",
      label: "Mode",
      type: "select" as const,
      options: [{ id: "smart", label: "Smart" }],
      currentValue: "smart",
    };
    const live = {
      models: [
        { id: "swe-2-high", name: "SWE-2", description: null },
        {
          id: "opus-medium",
          name: "Opus",
          description: null,
          options: [level(["low", "max"])],
        },
        { id: "adaptive", name: "Adaptive", description: null, options: [] },
      ],
      currentModelId: "swe-2-high",
      configOptions: [level(["medium", "high", "max"]), mode],
      modelOptionIds: ["thought_level"],
    };
    // An earlier session left an effort on Adaptive; the probe now says it has none.
    const earlier = {
      ...provider,
      models: [
        {
          slug: "adaptive",
          name: "Adaptive",
          isCustom: false,
          capabilities: { optionDescriptors: [level(["high"])] },
        },
      ],
    } as ServerProvider;
    const models = applyAcpRegistryLiveConfiguration(earlier, live, []).models;
    expect(models.map((model) => model.capabilities?.optionDescriptors ?? [])).toEqual([
      [level(["medium", "high", "max"]), mode],
      [mode, level(["low", "max"])],
      [mode],
    ]);
  });

  it("keeps what an earlier check read for models a probe ran out of time on", () => {
    const level = {
      id: "thought_level",
      label: "Thinking",
      type: "select" as const,
      role: "reasoning" as const,
      options: [{ id: "low", label: "low" }],
      currentValue: "low",
    };
    const snapshot = buildCheckedAcpRegistrySnapshot({
      ...identity,
      settings: decodeSettings({ agentId: "test-agent" }),
      checkedAt: "2026-11-18T10:00:00.000Z",
      inspection: { status: "ready", agentId: "test-agent", version: "1.0.0", distribution: "npx" },
      previousModels: [
        {
          slug: "late",
          name: "Late",
          isCustom: false,
          capabilities: { optionDescriptors: [level] },
        },
      ],
      probe: {
        probe: {
          instanceId: identity.instanceId,
          ready: true,
          icon: null,
          authMethods: [],
          models: [
            { id: "now", name: "Now", description: null },
            { id: "late", name: "Late", description: null },
            { id: "read", name: "Read", description: null, options: [] },
          ],
          currentModelId: "now",
          configOptions: [{ ...level, id: "thought_level" }],
          modelOptionIds: ["thought_level"],
          sessionManagement: noSessionManagement,
        },
        slashCommands: [],
        skills: [],
      },
    });
    expect(snapshot.models.map((model) => model.capabilities?.optionDescriptors ?? [])).toEqual([
      [level],
      [level],
      [],
    ]);
  });

  it("maps registry inspection status to provider readiness", () => {
    expect(
      acpRegistrySnapshotReadiness({
        status: "ready",
        agentId: "gemini-cli",
        version: "1.2.3",
        distribution: "npx",
      }),
    ).toEqual({ installed: true, version: "1.2.3", status: "ready" });

    expect(
      acpRegistrySnapshotReadiness({
        status: "missing_runner",
        agentId: "gemini-cli",
        version: "1.2.3",
        distribution: "npx",
        runner: "npx",
      }),
    ).toMatchObject({ installed: false, version: "1.2.3", status: "error" });

    expect(
      acpRegistrySnapshotReadiness({
        status: "missing_runner",
        version: null,
        distribution: "local",
      }),
    ).toEqual({
      installed: false,
      version: null,
      status: "error",
      message: "The program of this agent was not found on this computer. Check its name or path.",
    });

    expect(
      acpRegistrySnapshotReadiness({
        status: "unprepared",
        agentId: "zed-agent",
        version: "2.0.0",
        distribution: "binary",
      }),
    ).toMatchObject({ installed: false, version: "2.0.0", status: "warning" });

    expect(
      acpRegistrySnapshotReadiness({ status: "failed", message: "Registry unavailable." }),
    ).toEqual({
      installed: false,
      version: null,
      status: "error",
      message: "Registry unavailable.",
    });
  });

  it("projects discovery without claiming authentication when no login methods are advertised", () => {
    const snapshot = buildCheckedAcpRegistrySnapshot({
      ...identity,
      settings: decodeSettings({
        agentId: "test-agent",
        customModels: [" custom-model ", "gpt-discovered"],
      }),
      checkedAt: "2026-08-13T10:00:00.000Z",
      inspection: {
        status: "ready",
        agentId: "test-agent",
        version: "1.0.0",
        distribution: "npx",
      },
      probe: {
        probe: {
          instanceId: identity.instanceId,
          ready: true,
          icon: null,
          authMethods: [],
          models: [{ id: "gpt-discovered", name: "GPT Discovered", description: null }],
          currentModelId: "gpt-discovered",
          configOptions: [],
          sessionManagement: noSessionManagement,
        },
        slashCommands: [{ name: "plan", description: "Create a plan", input: { hint: "topic" } }],
        skills: [{ name: "workspace-skill", path: "acp://skill/workspace-skill", enabled: true }],
      },
    });

    expect(snapshot.auth).toEqual({ status: "unknown", canLogout: false });
    expect(snapshot.supportsTextGeneration).toBe(false);
    expect(
      snapshot.models.map(({ slug, name, isCustom, isDefault }) => ({
        slug,
        name,
        isCustom,
        isDefault,
      })),
    ).toEqual([
      {
        slug: "gpt-discovered",
        name: "GPT Discovered",
        isCustom: false,
        isDefault: true,
      },
      {
        slug: "custom-model",
        name: "custom-model",
        isCustom: true,
        isDefault: undefined,
      },
    ]);
    expect(snapshot.slashCommands).toEqual([
      { name: "plan", description: "Create a plan", input: { hint: "topic" } },
    ]);
    expect(snapshot.skills).toEqual([
      { name: "workspace-skill", path: "acp://skill/workspace-skill", enabled: true },
    ]);
  });

  it("keeps a default model only when the agent advertises none", () => {
    const snapshot = buildCheckedAcpRegistrySnapshot({
      ...identity,
      settings: decodeSettings({ agentId: "test-agent" }),
      checkedAt: "2026-08-13T10:00:00.000Z",
      inspection: {
        status: "ready",
        agentId: "test-agent",
        version: "1.0.0",
        distribution: "uvx",
      },
      probe: {
        probe: {
          instanceId: identity.instanceId,
          ready: true,
          icon: null,
          authMethods: [],
          models: [],
          currentModelId: null,
          configOptions: [],
          sessionManagement: noSessionManagement,
        },
        slashCommands: [],
        skills: [],
      },
    });

    expect(snapshot.models.map((model) => model.slug)).toEqual(["default"]);
    expect(snapshot.models[0]?.isDefault).toBe(true);
  });

  it.each(["registry", "local"] as const)(
    "reports failed authentication after successful %s inspection",
    (source) => {
      const snapshot = buildCheckedAcpRegistrySnapshot({
        ...identity,
        settings: decodeSettings({
          source,
          ...(source === "local" ? { commandPath: "test-agent" } : { agentId: "test-agent" }),
          authMethodId: "grok-login",
        }),
        checkedAt: "2026-08-13T10:00:00.000Z",
        inspection: {
          status: "ready",
          agentId: "test-agent",
          version: source === "local" ? null : "1.0.0",
          distribution: source === "local" ? "local" : "binary",
        },
        probeError: new AcpRegistryOperationError({
          reason: "authentication_failed",
          message: "Login required.",
          authMethods: [
            {
              id: "api-key",
              name: "API key",
              description: null,
              type: "env_var",
            },
            {
              id: "grok-login",
              name: "Log in with Grok",
              description: null,
              type: "agent",
            },
          ],
        }),
      });

      expect(snapshot).toMatchObject({
        installed: true,
        version: source === "local" ? null : "1.0.0",
        status: "warning",
        setup: { canAuthenticate: true },
        auth: {
          status: "unauthenticated",
          type: "agent",
          label: "Log in with Grok",
        },
        message: 'Sign in in provider settings using "Log in with Grok".',
      });
    },
  );

  it.effect("runs the disposable probe only after local inspection is ready", () =>
    Effect.gen(function* () {
      const settings = decodeSettings({ agentId: "test-agent" });
      const environment = { PATH: "/provider/bin" };
      let receivedEnvironment: NodeJS.ProcessEnv | undefined;
      const snapshot = yield* checkAcpRegistryProviderStatus(
        {
          ...identity,
          settings,
          cwd: "/workspace",
          environment,
        },
        (input) =>
          Effect.sync(() => {
            receivedEnvironment = input.environment;
            return {
              probe: {
                instanceId: identity.instanceId,
                ready: true as const,
                icon: null,
                authMethods: [],
                models: [{ id: "agent-model", name: "Agent Model", description: null }],
                currentModelId: "agent-model",
                configOptions: [],
                sessionManagement: noSessionManagement,
              },
              slashCommands: [{ name: "review" }],
              skills: [],
            };
          }),
      ).pipe(
        Effect.provideService(
          AcpRegistrySupport.AcpRegistryCatalog,
          catalogWithInspection({
            status: "ready",
            agentId: "test-agent",
            version: "1.0.0",
            distribution: "npx",
          }),
        ),
      );

      expect(receivedEnvironment).toBe(environment);
      expect(snapshot).toMatchObject({
        auth: { status: "unknown" },
        models: [{ slug: "agent-model" }],
        slashCommands: [{ name: "review" }],
        skills: [],
      });
    }),
  );

  it.effect("downloads a registry agent that settings name but this machine never prepared", () =>
    Effect.gen(function* () {
      const prepared: Array<string> = [];
      let downloaded = false;
      const catalog: AcpRegistrySupport.AcpRegistryCatalog["Service"] = {
        ...catalogWithInspection({
          status: "unprepared",
          agentId: "devin",
          version: "3000.1.0",
          distribution: "binary",
        }),
        prepare: (input) =>
          Effect.sync(() => {
            prepared.push(input.agentId);
            downloaded = true;
            return {
              agentId: input.agentId,
              version: "3000.1.0",
              distribution: "binary" as const,
              prepared: true as const,
            };
          }),
        inspect: () =>
          Effect.sync(() =>
            downloaded
              ? {
                  status: "ready" as const,
                  agentId: "devin",
                  version: "3000.1.0",
                  distribution: "binary" as const,
                }
              : {
                  status: "unprepared" as const,
                  agentId: "devin",
                  version: "3000.1.0",
                  distribution: "binary" as const,
                },
          ),
      };
      const snapshot = yield* checkAcpRegistryProviderStatus(
        {
          ...identity,
          settings: decodeSettings({ agentId: "devin" }),
          cwd: "/workspace",
          environment: {},
        },
        () =>
          Effect.succeed({
            probe: {
              instanceId: identity.instanceId,
              ready: true as const,
              icon: null,
              authMethods: [],
              models: [{ id: "swe-2", name: "SWE-2", description: null }],
              currentModelId: "swe-2",
              configOptions: [],
              sessionManagement: noSessionManagement,
            },
            slashCommands: [],
            skills: [],
          }),
      ).pipe(Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, catalog));

      expect(prepared).toEqual(["devin"]);
      expect(snapshot).toMatchObject({ installed: true, models: [{ slug: "swe-2" }] });
    }),
  );

  it("runs the background check for an agent that only awaits its download", () => {
    const readiness = (inspection: AcpRegistrySupport.AcpRegistryInspection) =>
      buildCheckedAcpRegistrySnapshot({
        ...identity,
        settings: decodeSettings({ agentId: "devin" }),
        checkedAt: "2026-11-19T01:00:00.000Z",
        inspection,
      });
    expect(
      awaitsRegistryDownload(
        readiness({
          status: "unprepared",
          agentId: "devin",
          version: "3000.1.0",
          distribution: "binary",
        }),
      ),
    ).toBe(true);
    expect(awaitsRegistryDownload(readiness({ status: "unconfigured" }))).toBe(false);
    expect(
      awaitsRegistryDownload(readiness({ status: "unsupported", agentId: "devin", version: "1" })),
    ).toBe(false);
    expect(
      awaitsRegistryDownload(
        readiness({
          status: "missing_runner",
          agentId: "devin",
          version: "1",
          distribution: "npx",
          runner: "npx",
        }),
      ),
    ).toBe(false);
  });

  it.effect("says why a registry agent could not be downloaded", () =>
    Effect.gen(function* () {
      const snapshot = yield* checkAcpRegistryProviderStatus(
        {
          ...identity,
          settings: decodeSettings({ agentId: "devin" }),
          cwd: "/workspace",
          environment: {},
        },
        () => Effect.die("no probe before the agent is downloaded"),
      ).pipe(
        Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, {
          ...catalogWithInspection({
            status: "unprepared",
            agentId: "devin",
            version: "3000.1.0",
            distribution: "binary",
          }),
          prepare: () =>
            Effect.fail(
              new AcpRegistrySupport.AcpRegistryError({
                reason: "install_failed",
                detail: "The download was interrupted.",
              }),
            ),
        }),
      );

      expect(snapshot).toMatchObject({ installed: false, status: "error" });
      expect(snapshot.message).toContain("'devin' could not be installed.");
    }),
  );

  it.effect("publishes concrete local readiness before background ACP discovery", () =>
    Effect.gen(function* () {
      const snapshot = yield* checkAcpRegistryProviderReadiness({
        ...identity,
        settings: decodeSettings({ agentId: "test-agent" }),
        environment: { PATH: "/provider/bin" },
      }).pipe(
        Effect.provideService(
          AcpRegistrySupport.AcpRegistryCatalog,
          catalogWithInspection({
            status: "ready",
            agentId: "test-agent",
            version: "1.0.0",
            distribution: "npx",
          }),
        ),
      );

      expect(snapshot).toMatchObject({
        installed: true,
        status: "ready",
        version: "1.0.0",
        auth: { status: "unknown" },
        message: "Checking its sign-in, models and commands…",
      });
    }),
  );
});

const fakeAgentSource = `
import { appendFileSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
const switchLog = process.argv[3];
const configFor = (id) => [
  { type: "select", category: "model", id: "model", name: "Model", currentValue: id,
    options: JSON.parse(readFileSync(process.argv[2], "utf8")).map(value => ({value, name: value})) },
  ...(id.startsWith("effort") ? [{ type: "select", category: "thought_level", id: "effort", name: "Effort",
    currentValue: "high", options: [{ value: "high", name: "High" }] }] : []),
];
createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  if (method === "initialize") {
    send({ id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } });
  } else if (method === "session/new") {
    const modelIds = JSON.parse(readFileSync(process.argv[2], "utf8"));
    send({
      id,
      result: {
        sessionId: "probe-session",
        ...(switchLog ? { configOptions: configFor(modelIds[0]) } : {}),
        models: {
          currentModelId: modelIds[0],
          availableModels: modelIds.map((modelId) => ({ modelId, name: modelId })),
        },
      },
    });
    send({
      method: "session/update",
      params: {
        sessionId: "probe-session",
        update: { sessionUpdate: "available_commands_update", availableCommands: [] },
      },
    });
  } else if (switchLog && method === "session/set_config_option") {
    appendFileSync(switchLog, params.value + "\\n");
    send({ id, result: { configOptions: configFor(params.value) } });
  } else {
    send({ id, result: {} });
  }
});
`;

const mistralInspection = {
  agentId: "mistral-vibe",
  version: "3.1.0",
  distribution: "uvx",
} as const;

function mistralBillingFetch(
  onRequest: (url: string, authorization: string | null) => void,
  failSubscription = () => false,
): typeof globalThis.fetch {
  return async (input, init) => {
    const url = String(input);
    expect(init?.method).toBe("GET");
    expect(init?.redirect).toBe("error");
    onRequest(url, new Headers(init?.headers).get("authorization"));
    switch (url) {
      case "https://api.mistral.ai/v1/billing/budget":
        return Response.json({
          vibe_budget: {
            usage_percentage: 100,
            initial_budget: 275,
            currency: "USD",
            reset_at: "2026-12-01T00:00:00Z",
            payg_enabled: false,
          },
          api_budget: {
            usage_percentage: "0.01446856",
            initial_budget: "32.50",
            currency: "EUR",
            reset_at: "2026-12-01T00:00:00Z",
            payg_enabled: false,
          },
          usage_percentage: 91,
        });
      case "https://api.mistral.ai/v1/billing/subscription":
        return failSubscription()
          ? Response.json({}, { status: 503 })
          : Response.json({ payg_enabled: true, vibe_payg_enabled: false });
      default:
        throw new Error("Unexpected URL");
    }
  };
}

const driverLayer = TestProviderHost.layer({ runBackgroundWork: false }).pipe(
  Layer.provideMerge(AcpRegistryRuntimeCoordinator.layer),
  Layer.provideMerge(IdAllocator.layer),
  Layer.provideMerge(McpProviderSessions.layer),
  Layer.provideMerge(
    Layer.succeed(
      ProviderEventLoggers.ProviderEventLoggers,
      ProviderEventLoggers.NoOpProviderEventLoggers,
    ),
  ),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

it.layer(driverLayer, { excludeTestServices: true })("AcpRegistryDriver", (it) => {
  it.effect("resumes Devin discovery from disk after restarting the driver", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped();
      const agent = `${directory}/probe.mjs`;
      const models = `${directory}/models.json`;
      const switches = `${directory}/switches.log`;
      yield* fs.writeFileString(agent, fakeAgentSource);
      const check = (catalog: string[], target: string) =>
        Effect.scoped(
          Effect.gen(function* () {
            yield* fs.writeFileString(models, JSON.stringify(catalog));
            yield* fs.writeFileString(switches, "");
            const instance = yield* AcpRegistryDriver.create({
              instanceId: ProviderInstanceId.make("acpRegistry_devin_restart_test"),
              displayName: "Devin",
              enabled: true,
              environment: [],
              config: decodeSettings({ agentId: "devin" }),
            }).pipe(
              Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, {
                ...catalogWithInspection({
                  status: "ready",
                  agentId: "devin",
                  version: "1",
                  distribution: "npx",
                }),
                resolve: () =>
                  Effect.succeed({
                    distribution: "local" as const,
                    spawn: { command: process.execPath, args: [agent, models, switches] },
                  }),
                maintenance: () =>
                  Effect.succeed({
                    provider: ProviderDriverKind.make("acpRegistry"),
                    packageName: null,
                    update: null,
                    latestVersion: null,
                  }),
              }),
            );
            const discovered = yield* instance.snapshot.streamChanges.pipe(
              Stream.filter((snapshot) =>
                snapshot.models.some(
                  (model) =>
                    model.slug === target &&
                    model.capabilities?.optionDescriptors?.some((option) => option.id === "effort"),
                ),
              ),
              Stream.runHead,
              Effect.forkScoped({ startImmediately: true }),
            );
            yield* instance.snapshot.refresh;
            yield* Fiber.join(discovered);
            return (yield* fs.readFileString(switches)).trim().split("\n");
          }),
        );
      expect((yield* check(["adaptive", "empty", "effort-a"], "effort-a"))[0]).toBe("empty");
      expect((yield* check(["adaptive", "empty", "effort-a", "effort-b"], "effort-b"))[0]).toBe(
        "effort-b",
      );
    }),
  );

  it.effect(
    "asks Devin for a model's options once until its version, list or sign-in changes",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const directory = yield* fs.makeTempDirectoryScoped();
        const agent = `${directory}/probe.mjs`;
        const models = `${directory}/models.json`;
        const switches = `${directory}/switches.log`;
        const credentials = `${directory}/data/devin/credentials.toml`;
        yield* fs.writeFileString(agent, fakeAgentSource);
        yield* fs.makeDirectory(`${directory}/data/devin`, { recursive: true });
        yield* fs.writeFileString(credentials, "key = 1");
        const catalog = ["adaptive", "effort-a", "effort-b"];
        /** The options asked for by the first check after a restart, and what it published. */
        const check = (input: { readonly version: string | null; readonly catalog: string[] }) =>
          Effect.scoped(
            Effect.gen(function* () {
              yield* fs.writeFileString(models, JSON.stringify(input.catalog));
              yield* fs.writeFileString(switches, "");
              const instance = yield* AcpRegistryDriver.create({
                instanceId: ProviderInstanceId.make("acpRegistry_devin_saved_reads_test"),
                displayName: "Devin",
                enabled: true,
                environment: [
                  { name: "XDG_DATA_HOME", value: `${directory}/data`, sensitive: false },
                  { name: "XDG_CACHE_HOME", value: `${directory}/cache`, sensitive: false },
                ],
                config: decodeSettings({ agentId: "devin" }),
              }).pipe(
                Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, {
                  ...catalogWithInspection(
                    input.version === null
                      ? { status: "ready", agentId: "devin", version: null, distribution: "local" }
                      : {
                          status: "ready",
                          agentId: "devin",
                          version: input.version,
                          distribution: "npx",
                        },
                  ),
                  resolve: () =>
                    Effect.succeed({
                      distribution: "local" as const,
                      spawn: { command: process.execPath, args: [agent, models, switches] },
                    }),
                  maintenance: () =>
                    Effect.succeed({
                      provider: ProviderDriverKind.make("acpRegistry"),
                      packageName: null,
                      update: null,
                      latestVersion: null,
                    }),
                }),
              );
              const checked = yield* instance.snapshot.streamChanges.pipe(
                Stream.filter(
                  (snapshot) =>
                    snapshot.refreshing !== true &&
                    input.catalog.every((id) => snapshot.models.some((model) => model.slug === id)),
                ),
                Stream.runHead,
                Effect.forkScoped({ startImmediately: true }),
              );
              yield* instance.snapshot.refresh;
              const snapshot = Option.getOrThrow(yield* Fiber.join(checked));
              const asked = (yield* fs.readFileString(switches)).trim();
              return {
                asked: asked === "" ? [] : asked.split("\n"),
                withEffort: snapshot.models
                  .filter((model) =>
                    model.capabilities?.optionDescriptors?.some((option) => option.id === "effort"),
                  )
                  .map((model) => model.slug),
              };
            }),
          );
        const everything = {
          asked: ["effort-a", "effort-b", "adaptive"],
          withEffort: ["effort-a", "effort-b"],
        };
        expect(yield* check({ version: "1", catalog })).toEqual(everything);
        expect(yield* check({ version: "1", catalog })).toEqual({ ...everything, asked: [] });
        expect(yield* check({ version: "2", catalog })).toEqual(everything);
        expect(yield* check({ version: "2", catalog })).toEqual({ ...everything, asked: [] });
        const longer = yield* check({ version: "2", catalog: [...catalog, "effort-c"] });
        expect(longer.asked[0]).toBe("effort-c");
        expect(longer.withEffort).toEqual(["effort-a", "effort-b", "effort-c"]);
        yield* check({ version: "2", catalog });
        yield* fs.writeFileString(credentials, "key = 2");
        expect(yield* check({ version: "2", catalog })).toEqual(everything);
        // A program that names no version anywhere could have been updated unnoticed.
        yield* check({ version: null, catalog });
        expect(yield* check({ version: null, catalog })).toEqual(everything);
      }),
  );

  it.effect("keeps options learned for each model across a refresh", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "acp-driver-" });
      const agentPath = path.join(directory, "agent.mjs");
      const modelsPath = path.join(directory, "models.json");
      yield* fileSystem.writeFileString(agentPath, fakeAgentSource);
      yield* fileSystem.writeFileString(modelsPath, JSON.stringify(["model-a", "model-b"]));
      const coordinator = yield* AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator;

      const instance = yield* AcpRegistryDriver.create({
        instanceId: identity.instanceId,
        displayName: identity.displayName,
        enabled: true,
        environment: [],
        config: decodeSettings({ agentId: "test-agent" }),
      }).pipe(
        Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, {
          ...catalogWithInspection({
            status: "ready",
            agentId: "test-agent",
            version: "1.0.0",
            distribution: "npx",
          }),
          resolve: () =>
            Effect.succeed({
              distribution: "npx" as const,
              spawn: { command: process.execPath, args: [agentPath, modelsPath] },
            }),
          // The driver checks for updates while publishing discovery.
          maintenance: () =>
            Effect.succeed({
              provider: ProviderDriverKind.make("acpRegistry"),
              packageName: null,
              update: null,
              latestVersion: null,
            }),
        }),
      );
      const effortBySlug = (snapshot: ServerProvider) =>
        snapshot.models
          .map(
            (model) =>
              `${model.slug}:${(model.capabilities?.optionDescriptors ?? []).map((option) => option.id).join("+")}`,
          )
          .join();
      const waitFor = (expected: string) =>
        instance.snapshot.streamChanges.pipe(
          Stream.filter((snapshot) => effortBySlug(snapshot) === expected),
          Stream.runHead,
        );
      const session = (currentModelId: string) =>
        normalizeAcpRegistryLiveConfiguration(
          [
            {
              id: "effort",
              name: "Effort",
              category: "thought_level",
              type: "select",
              currentValue: "high",
              options: [
                { value: "low", name: "Low" },
                { value: "high", name: "High" },
              ],
            },
          ],
          undefined,
          {
            currentModelId,
            availableModels: [
              { modelId: "model-a", name: "model-a" },
              { modelId: "model-b", name: "model-b" },
            ],
          },
        );

      const probed = yield* waitFor("model-a:,model-b:").pipe(
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* instance.snapshot.refresh;
      yield* Fiber.join(probed);
      const learned = yield* waitFor("model-a:effort,model-b:effort").pipe(
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* coordinator.publishLiveConfiguration(identity.instanceId, session("model-b"));
      yield* coordinator.publishLiveConfiguration(identity.instanceId, session("model-a"));
      yield* Fiber.join(learned);

      yield* instance.snapshot.refresh;
      expect(effortBySlug(yield* instance.snapshot.getSnapshot)).toBe(
        "model-a:effort,model-b:effort",
      );

      const config = session("model-b");
      const publishModeOnly = (currentModelId: string) =>
        Effect.gen(function* () {
          const changed = yield* instance.snapshot.streamChanges.pipe(
            Stream.filter((snapshot) =>
              snapshot.models.some(
                (model) =>
                  model.slug === currentModelId &&
                  model.capabilities?.optionDescriptors?.some(
                    (option) => option.id === "mode" && option.label === `Mode ${currentModelId}`,
                  ),
              ),
            ),
            Stream.runHead,
            Effect.forkScoped({ startImmediately: true }),
          );
          yield* coordinator.publishLiveConfiguration(identity.instanceId, {
            ...config,
            currentModelId,
            models: [...config.models, { id: "model-c", name: "model-c", description: null }],
            // The label tells this update apart from the one before it.
            configOptions: [{ id: "mode", label: `Mode ${currentModelId}`, type: "boolean" }],
            modelOptionIds: [],
          });
          return Option.getOrThrow(yield* Fiber.join(changed));
        });
      const partial = yield* publishModeOnly("model-b");
      expect(
        partial.models
          .find((model) => model.slug === "model-b")
          ?.capabilities?.optionDescriptors?.map((option) => option.id),
      ).toEqual(["mode", "effort"]);
      yield* publishModeOnly("model-c");
      const restored = yield* makeAcpRegistryLearnedModelOptions({
        instanceId: identity.instanceId,
        cacheDir: (yield* ProviderHost.ProviderHost).paths.providerStatusCacheDir,
      });
      expect(yield* restored.readModelIds).toEqual(new Set(["model-a", "model-b"]));
    }),
  );

  it.effect("drops cached and session-reported models when its caches are invalidated", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "acp-driver-" });
      const agentPath = path.join(directory, "agent.mjs");
      const modelsPath = path.join(directory, "models.json");
      yield* fileSystem.writeFileString(agentPath, fakeAgentSource);
      yield* fileSystem.writeFileString(modelsPath, JSON.stringify(["old-model"]));
      const coordinator = yield* AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator;

      const instance = yield* AcpRegistryDriver.create({
        instanceId: identity.instanceId,
        displayName: identity.displayName,
        enabled: true,
        environment: [],
        config: decodeSettings({ agentId: "test-agent" }),
      }).pipe(
        Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, {
          ...catalogWithInspection({
            status: "ready",
            agentId: "test-agent",
            version: "1.0.0",
            distribution: "npx",
          }),
          resolve: () =>
            Effect.succeed({
              distribution: "npx" as const,
              spawn: { command: process.execPath, args: [agentPath, modelsPath] },
            }),
          // The driver checks for updates while publishing discovery.
          maintenance: () =>
            Effect.succeed({
              provider: ProviderDriverKind.make("acpRegistry"),
              packageName: null,
              update: null,
              latestVersion: null,
            }),
        }),
      );
      const modelSlugs = instance.snapshot.streamChanges.pipe(
        Stream.map((snapshot) => snapshot.models.map((model) => model.slug)),
      );
      const waitForModels = (expected: ReadonlyArray<string>) =>
        modelSlugs.pipe(
          Stream.filter((slugs) => slugs.join() === expected.join()),
          Stream.runHead,
        );

      const probed = yield* waitForModels(["old-model"]).pipe(
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* instance.snapshot.refresh;
      yield* Fiber.join(probed);
      yield* coordinator.publishLiveConfiguration(
        identity.instanceId,
        normalizeAcpRegistryLiveConfiguration([], undefined, {
          currentModelId: "old-model",
          availableModels: [{ modelId: "old-model", name: "old-model" }],
        }),
      );
      yield* fileSystem.writeFileString(modelsPath, JSON.stringify(["old-model", "new-model"]));

      const refreshed = yield* waitForModels(["old-model", "new-model"]).pipe(
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* instance.invalidateCaches ?? Effect.void;
      yield* instance.snapshot.refresh;
      expect(Option.isSome(yield* Fiber.join(refreshed))).toBe(true);
    }),
  );

  it.effect("shows an agent whose program is gone as gone, also after an earlier chat", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "acp-driver-" });
      const agentPath = path.join(directory, "agent.mjs");
      const modelsPath = path.join(directory, "models.json");
      yield* fileSystem.writeFileString(agentPath, fakeAgentSource);
      yield* fileSystem.writeFileString(modelsPath, JSON.stringify(["model-a"]));
      const coordinator = yield* AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator;
      const program = { agentId: "test-agent", version: "1.0.0", distribution: "npx" } as const;
      let gone = false;
      const instance = yield* AcpRegistryDriver.create({
        instanceId: identity.instanceId,
        displayName: identity.displayName,
        enabled: true,
        environment: [],
        config: decodeSettings({ agentId: "test-agent" }),
      }).pipe(
        Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, {
          ...catalogWithInspection({ status: "ready", ...program }),
          inspect: () =>
            Effect.sync(() =>
              gone
                ? { status: "missing_runner", runner: "npm", ...program }
                : { status: "ready", ...program },
            ),
          resolve: () =>
            Effect.succeed({
              distribution: "npx" as const,
              spawn: { command: process.execPath, args: [agentPath, modelsPath] },
            }),
          maintenance: () =>
            Effect.succeed({
              provider: ProviderDriverKind.make("acpRegistry"),
              packageName: null,
              update: null,
              latestVersion: null,
            }),
        }),
      );
      const waitFor = (matches: (provider: ServerProvider) => boolean) =>
        instance.snapshot.streamChanges.pipe(
          Stream.filter(matches),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
          Effect.forkScoped({ startImmediately: true }),
        );
      const ready = yield* waitFor((provider) => provider.models[0]?.slug === "model-a");
      yield* instance.snapshot.refresh;
      yield* Fiber.join(ready);
      yield* coordinator.publishLiveConfiguration(
        identity.instanceId,
        normalizeAcpRegistryLiveConfiguration([], undefined, {
          currentModelId: "model-a",
          availableModels: [{ modelId: "model-a", name: "model-a" }],
        }),
      );

      gone = true;
      const checked = yield* waitFor((provider) => !provider.installed);
      yield* instance.snapshot.refresh;
      expect(yield* Fiber.join(checked)).toMatchObject({
        status: "error",
        message: expect.any(String),
      });
    }),
  );

  it.effect("brings the models back after a chat session's start made discovery step aside", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "acp-driver-" });
      const agentPath = path.join(directory, "agent.mjs");
      const modelsPath = path.join(directory, "models.json");
      yield* fileSystem.writeFileString(agentPath, fakeAgentSource);
      yield* fileSystem.writeFileString(modelsPath, JSON.stringify(["model-a", "model-b"]));
      const coordinator = yield* AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator;
      const steppedAside = yield* Deferred.make<void>();
      let chatStarting = false;

      const instance = yield* AcpRegistryDriver.create({
        instanceId: identity.instanceId,
        displayName: identity.displayName,
        enabled: true,
        environment: [],
        config: decodeSettings({ agentId: "test-agent" }),
      }).pipe(
        Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, {
          ...catalogWithInspection({
            status: "ready",
            agentId: "test-agent",
            version: "1.0.0",
            distribution: "npx",
          }),
          resolve: () =>
            Effect.succeed({
              distribution: "npx" as const,
              spawn: { command: process.execPath, args: [agentPath, modelsPath] },
            }),
          maintenance: () =>
            Effect.succeed({
              provider: ProviderDriverKind.make("acpRegistry"),
              packageName: null,
              update: null,
              latestVersion: null,
            }),
        }),
        // The real coordinator, saying when it turned away the discovery of a check made
        // during the chat start. Sign-in discovery reuses a probe built before that.
        Effect.provideService(AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator, {
          ...coordinator,
          runBackgroundProbe: (agentId, effect) => {
            const madeDuringChatStart = chatStarting;
            return coordinator
              .runBackgroundProbe(agentId, effect)
              .pipe(
                Effect.tap((result) =>
                  madeDuringChatStart && Option.isNone(result)
                    ? Deferred.succeed(steppedAside, undefined)
                    : Effect.void,
                ),
              );
          },
        }),
      );
      const slugs = (snapshot: ServerProvider) => snapshot.models.map((model) => model.slug);
      const waitForModels = instance.snapshot.streamChanges.pipe(
        Stream.filter((snapshot) => slugs(snapshot).join() === "model-a,model-b"),
        Stream.runHead,
      );

      // The startup check reads the models. It is the only check so far, so nothing is left running.
      const probed = yield* waitForModels.pipe(Effect.forkScoped({ startImmediately: true }));
      if (slugs(yield* instance.snapshot.getSnapshot).join() !== "model-a,model-b") {
        yield* Fiber.join(probed);
      }

      // A chat of this agent is starting, so a check made now cannot run its discovery.
      // It keeps the last known good model list instead of replacing it with "default".
      const sessionStarting = yield* Deferred.make<void>();
      const sessionStarted = yield* Deferred.make<void>();
      const session = yield* coordinator
        .withForegroundStartup(
          "test-agent",
          Deferred.succeed(sessionStarting, undefined).pipe(
            Effect.andThen(Deferred.await(sessionStarted)),
          ),
        )
        .pipe(Effect.forkScoped({ startImmediately: true }));
      yield* Deferred.await(sessionStarting);
      chatStarting = true;
      const duringStart = yield* instance.snapshot.refresh;
      expect(slugs(duringStart)).toEqual(["model-a", "model-b"]);
      expect(duringStart.refreshing).toBe(true);
      yield* Deferred.await(steppedAside);
      expect(slugs(yield* instance.snapshot.getSnapshot)).toEqual(["model-a", "model-b"]);

      // Nothing else checks this provider again: the start ending is what settles the check.
      const settled = yield* instance.snapshot.streamChanges.pipe(
        Stream.filter(
          (snapshot) =>
            snapshot.refreshing !== true && slugs(snapshot).join() === "model-a,model-b",
        ),
        Stream.runHead,
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* Deferred.succeed(sessionStarted, undefined);
      yield* Fiber.join(session);
      expect(Option.isSome(yield* Fiber.join(settled))).toBe(true);
    }),
  );

  it("keeps last known good models on unfinished or failed checks, but clears them on auth, version, or binary changes", () => {
    const previousModels: ServerProvider["models"] = [
      {
        slug: "model-a",
        name: "Model A",
        isCustom: false,
        isDefault: true,
        capabilities: null,
      },
      {
        slug: "model-b",
        name: "Model B",
        isCustom: false,
        capabilities: null,
      },
    ];
    const baseSettings = decodeSettings({ agentId: "test-agent" });

    // Readiness check while binary is unchanged keeps previous models.
    const readinessSame = buildCheckedAcpRegistrySnapshot({
      ...identity,
      settings: baseSettings,
      checkedAt: "2026-12-19T05:00:00.000Z",
      inspection: {
        status: "ready",
        agentId: "test-agent",
        version: "1.0.0",
        distribution: "npx",
      },
      previousModels,
      previousVersion: "1.0.0",
    });
    expect(readinessSame.models.map((m) => m.slug)).toEqual(["model-a", "model-b"]);

    // Failed discovery probe on the same version keeps previous models.
    const probeFailedSame = buildCheckedAcpRegistrySnapshot({
      ...identity,
      settings: baseSettings,
      checkedAt: "2026-12-19T05:00:00.000Z",
      inspection: {
        status: "ready",
        agentId: "test-agent",
        version: "1.0.0",
        distribution: "npx",
      },
      probeError: new AcpRegistryOperationError({
        reason: "probe_failed",
        message: "Probe timed out.",
      }),
      previousModels,
      previousVersion: "1.0.0",
    });
    expect(probeFailedSame.status).toBe("warning");
    expect(probeFailedSame.refreshing).toBe(true);
    expect(probeFailedSame.models.map((m) => m.slug)).toEqual(["model-a", "model-b"]);

    // Binary version change does NOT keep old models.
    const versionChanged = buildCheckedAcpRegistrySnapshot({
      ...identity,
      settings: baseSettings,
      checkedAt: "2026-12-19T05:00:00.000Z",
      inspection: {
        status: "ready",
        agentId: "test-agent",
        version: "2.0.0",
        distribution: "npx",
      },
      probeError: new AcpRegistryOperationError({
        reason: "probe_failed",
        message: "Probe timed out.",
      }),
      previousModels,
      previousVersion: "1.0.0",
    });
    expect(versionChanged.models.map((m) => m.slug)).toEqual(["default"]);

    // Authentication failure does NOT keep old models.
    const authFailed = buildCheckedAcpRegistrySnapshot({
      ...identity,
      settings: baseSettings,
      checkedAt: "2026-12-19T05:00:00.000Z",
      inspection: {
        status: "ready",
        agentId: "test-agent",
        version: "1.0.0",
        distribution: "npx",
      },
      probeError: new AcpRegistryOperationError({
        reason: "authentication_failed",
        message: "Login required.",
      }),
      previousModels,
      previousVersion: "1.0.0",
    });
    expect(authFailed.auth.status).toBe("unauthenticated");
    expect(authFailed.models.map((m) => m.slug)).toEqual(["default"]);

    // Missing binary does NOT keep old models.
    const missingBinary = buildCheckedAcpRegistrySnapshot({
      ...identity,
      settings: baseSettings,
      checkedAt: "2026-12-19T05:00:00.000Z",
      inspection: {
        status: "missing_runner",
        agentId: "test-agent",
        version: "1.0.0",
        distribution: "npx",
        runner: "npx",
      },
      previousModels,
      previousVersion: "1.0.0",
    });
    expect(missingBinary.installed).toBe(false);
    expect(missingBinary.models.map((m) => m.slug)).toEqual(["default"]);
  });

  it.effect("marks the aliases Vibe's config defines, and only for Vibe", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "acp-vibe-" });
      const agentPath = path.join(directory, "agent.mjs");
      const modelsPath = path.join(directory, "models.json");
      const vibeHome = path.join(directory, "vibe-home");
      yield* fileSystem.writeFileString(agentPath, fakeAgentSource);
      yield* fileSystem.writeFileString(
        modelsPath,
        JSON.stringify(["glm-5-3", "work", "mistral-medium-3.5"]),
      );
      yield* fileSystem.makeDirectory(vibeHome);
      yield* fileSystem.writeFileString(
        path.join(vibeHome, "config.toml"),
        `[[models]]
alias = "glm-5-3"
name = "zai-glm-5-3"
provider = "mistral"

[[models]]
alias = "mistral-large-4"
name = "mistral-large-4-0-8"
provider = "mistral"

[[models]]
alias = "work"
name = "devstral-2-0-1"
provider = "mistral"
`,
      );
      const coordinator = yield* AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator;
      const create = (instanceId: ProviderInstanceId, agentId: string) =>
        AcpRegistryDriver.create({
          instanceId,
          displayName: "Vibe",
          enabled: true,
          environment: [{ name: "VIBE_HOME", value: vibeHome, sensitive: false }],
          config: decodeSettings({ agentId }),
        }).pipe(
          Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, {
            ...catalogWithInspection({ ...mistralInspection, agentId, status: "ready" }),
            resolve: () =>
              Effect.succeed({
                distribution: "uvx" as const,
                spawn: { command: process.execPath, args: [agentPath, modelsPath] },
              }),
            maintenance: () =>
              Effect.succeed({
                provider: ProviderDriverKind.make("acpRegistry"),
                packageName: null,
                update: null,
                latestVersion: null,
              }),
          }),
        );
      const marks = (snapshot: ServerProvider) =>
        snapshot.models.map((model) => [
          model.slug,
          "aliasFor" in model ? model.aliasFor : undefined,
        ]);
      const discovered = (instance: Effect.Success<ReturnType<typeof create>>) =>
        instance.snapshot.streamChanges.pipe(
          Stream.filter((snapshot) => snapshot.models.some(({ slug }) => slug === "work")),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
          Effect.forkScoped({ startImmediately: true }),
        );

      const vibeId = ProviderInstanceId.make("acpRegistry_mistral-vibe");
      const vibe = yield* create(vibeId, "mistral-vibe");
      const probed = yield* discovered(vibe);
      yield* vibe.snapshot.refresh;
      expect(marks(yield* Fiber.join(probed))).toEqual([
        ["glm-5-3", "zai-glm-5-3"],
        ["work", "devstral-2-0-1"],
        ["mistral-medium-3.5", undefined],
      ]);

      const live = yield* vibe.snapshot.streamChanges.pipe(
        Stream.filter((snapshot) => snapshot.models.length === 2),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* coordinator.publishLiveConfiguration(
        vibeId,
        normalizeAcpRegistryLiveConfiguration([], undefined, {
          currentModelId: "mistral-large-4",
          availableModels: [
            { modelId: "mistral-large-4", name: "mistral-large-4" },
            { modelId: "mistral-medium-3.5", name: "mistral-medium-3.5" },
          ],
        }),
      );
      expect(marks(yield* Fiber.join(live))).toEqual([
        ["mistral-large-4", "mistral-large-4-0-8"],
        ["mistral-medium-3.5", undefined],
      ]);

      const other = yield* create(identity.instanceId, "test-agent");
      const otherProbed = yield* discovered(other);
      yield* other.snapshot.refresh;
      expect(marks(yield* Fiber.join(otherProbed))).toEqual([
        ["glm-5-3", undefined],
        ["work", undefined],
        ["mistral-medium-3.5", undefined],
      ]);
    }).pipe(
      Effect.provideService(HostProcess.Environment, {}),
      Effect.provideService(FetchHttpClient.Fetch, () => {
        throw new Error("Vibe aliases must not reach the network");
      }),
    ),
  );

  it.effect("publishes Devin daily and weekly usage limits on the ACP registry snapshot", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "acp-devin-limits-" });
      const agentPath = path.join(directory, "agent.mjs");
      const modelsPath = path.join(directory, "models.json");
      const cliCacheDir = path.join(directory, "devin", "cli");
      yield* fileSystem.makeDirectory(cliCacheDir, { recursive: true });
      yield* fileSystem.writeFileString(agentPath, fakeAgentSource);
      yield* fileSystem.writeFileString(modelsPath, JSON.stringify(["swe-2-high"]));

      const nowSecs = Math.floor((yield* Clock.currentTimeMillis) / 1000);

      // Minimal scrubbed protobuf UserStatus -> PlanStatus(daily=100%, weekly=94%, reset unix timestamps).
      const varint = (value: bigint) => {
        const bytes: number[] = [];
        let remaining = value;
        while (remaining >= 0x80n) {
          bytes.push(Number((remaining & 0x7fn) | 0x80n));
          remaining >>= 7n;
        }
        bytes.push(Number(remaining));
        return bytes;
      };
      const field = (num: number, value: bigint) => [...varint(BigInt(num << 3)), ...varint(value)];
      const planStatus = [
        ...field(14, 100n),
        ...field(15, 94n),
        ...field(17, 1795248000n),
        ...field(18, 1795334400n),
      ];
      const userStatus = Uint8Array.from([
        ...varint(BigInt((13 << 3) | 2)),
        ...varint(BigInt(planStatus.length)),
        ...planStatus,
      ]);
      yield* fileSystem.writeFileString(
        path.join(cliCacheDir, "user_status.test0001.bin"),
        JSON.stringify({
          version: 1,
          identity_digest: "00000000000000000000000000000000",
          fetched_at_secs: nowSecs - 5,
          payload: Buffer.from(userStatus).toString("base64"),
        }),
      );

      const instance = yield* AcpRegistryDriver.create({
        instanceId: ProviderInstanceId.make("acpRegistry_devin"),
        displayName: "Devin",
        enabled: true,
        environment: [{ name: "XDG_CACHE_HOME", value: directory, sensitive: false }],
        config: decodeSettings({ source: "local", commandPath: "devin", agentId: "devin" }),
      }).pipe(
        Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, {
          ...catalogWithInspection({
            status: "ready",
            agentId: "devin",
            version: "3000.14.30821",
            distribution: "binary",
          }),
          resolve: () =>
            Effect.succeed({
              distribution: "local" as const,
              spawn: { command: process.execPath, args: [agentPath, modelsPath] },
            }),
          maintenance: () =>
            Effect.succeed({
              provider: ProviderDriverKind.make("acpRegistry"),
              packageName: null,
              update: null,
              latestVersion: null,
            }),
        }),
      );

      const withLimits = yield* instance.snapshot.streamChanges.pipe(
        Stream.filter((snapshot) => (snapshot.usageLimits?.windows.length ?? 0) === 2),
        Stream.runHead,
        Effect.forkScoped({ startImmediately: true }),
      );
      const current = yield* instance.snapshot.getSnapshot;
      const snapshot =
        (current.usageLimits?.windows.length ?? 0) === 2
          ? current
          : yield* instance.snapshot.refresh.pipe(
              Effect.andThen(Fiber.join(withLimits)),
              Effect.map(Option.getOrThrow),
            );
      expect(snapshot.usageLimits?.windows).toEqual([
        {
          id: "daily",
          kind: "session",
          label: "Daily",
          usedPercent: 0,
          windowDurationMins: 1440,
          resetsAt: "2026-11-21T08:00:00.000Z",
        },
        {
          id: "weekly",
          kind: "weekly",
          label: "Weekly",
          usedPercent: 6,
          windowDurationMins: 10080,
          resetsAt: "2026-11-22T08:00:00.000Z",
        },
      ]);
    }),
  );

  it.effect("publishes probeFailed with a notice when Devin usage limits cannot be read", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "acp-devin-fail-" });
      const instance = yield* AcpRegistryDriver.create({
        instanceId: ProviderInstanceId.make("acpRegistry_devin"),
        displayName: "Devin",
        enabled: true,
        environment: [{ name: "XDG_CACHE_HOME", value: directory, sensitive: false }],
        config: decodeSettings({ agentId: "devin" }),
      }).pipe(
        Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, {
          ...catalogWithInspection({
            status: "missing_runner",
            agentId: "devin",
            version: "3000.14.30821",
            distribution: "binary",
            runner: "devin",
          }),
          maintenance: () =>
            Effect.succeed({
              provider: ProviderDriverKind.make("acpRegistry"),
              packageName: null,
              update: null,
              latestVersion: null,
            }),
        }),
      );

      const withNotice = yield* instance.snapshot.streamChanges.pipe(
        Stream.filter((snapshot) => snapshot.usageLimits?.unavailable?.reason === "probeFailed"),
        Stream.runHead,
        Effect.forkScoped({ startImmediately: true }),
      );
      const current = yield* instance.snapshot.getSnapshot;
      const snapshot =
        current.usageLimits?.unavailable?.reason === "probeFailed"
          ? current
          : yield* instance.snapshot.refresh.pipe(
              Effect.andThen(Fiber.join(withNotice)),
              Effect.map(Option.getOrThrow),
            );
      expect(snapshot.usageLimits?.unavailable).toEqual({
        reason: "probeFailed",
        message: "Devin could not read usage limits.",
      });
    }),
  );

  it.effect("reads both Mistral allowances on refresh and reports a failed read", () => {
    const calls: string[] = [];
    let failSubscription = false;
    const fetch = mistralBillingFetch(
      (url, authorization) => {
        calls.push(url);
        expect(authorization).toBe("Bearer fake-key");
      },
      () => failSubscription,
    );
    return Effect.gen(function* () {
      const instance = yield* AcpRegistryDriver.create({
        instanceId: ProviderInstanceId.make("acpRegistry_mistral-vibe"),
        displayName: "Mistral Vibe",
        enabled: true,
        environment: [{ name: "MISTRAL_API_KEY", value: "fake-key", sensitive: true }],
        config: decodeSettings({ agentId: "mistral-vibe" }),
      });
      const nextReading = (failed: boolean) =>
        instance.snapshot.streamChanges.pipe(
          Stream.filter(({ usageLimits }) =>
            failed
              ? usageLimits?.unavailable?.reason === "probeFailed"
              : usageLimits?.windows.length === 2,
          ),
          Stream.runHead,
          Effect.map((snapshot) => Option.getOrThrow(snapshot).usageLimits),
          Effect.forkScoped({ startImmediately: true }),
        );
      const pending = yield* nextReading(false);
      const current = (yield* instance.snapshot.getSnapshot).usageLimits;
      const live = current?.windows.length === 2 ? current : yield* Fiber.join(pending);
      expect(live?.windows).toEqual([
        {
          id: "vibe",
          kind: "monthly",
          label: "Vibe & Studio",
          usedPercent: 100,
          limited: true,
          resetsAt: "2026-12-01T00:00:00.000Z",
          includedBudget: { amount: 275, currency: "USD" },
          payAsYouGo: false,
        },
        {
          id: "api",
          kind: "monthly",
          label: "API",
          usedPercent: 0.01446856,
          limited: false,
          resetsAt: "2026-12-01T00:00:00.000Z",
          includedBudget: { amount: 32.5, currency: "EUR" },
          payAsYouGo: true,
          informational: true,
        },
      ]);
      expect(calls).toHaveLength(2);

      failSubscription = true;
      const failed = yield* nextReading(true);
      yield* instance.snapshot.refresh;
      const reading = yield* Fiber.join(failed);
      expect(reading?.windows).toEqual([]);
      expect(reading?.credentialFingerprint).toBe(live?.credentialFingerprint);
      expect(reading?.unavailable?.message).toBe("Mistral could not report usage limits.");
      expect(calls).toHaveLength(4);
    }).pipe(
      Effect.provideService(FetchHttpClient.Fetch, fetch),
      Effect.provide(
        TestProviderHost.layer({
          runBackgroundWork: false,
          savedApiKey: () => Effect.sync(() => Redacted.make("fake-saved-key")),
        }),
      ),
      Effect.provideService(
        AcpRegistrySupport.AcpRegistryCatalog,
        catalogWithInspection({
          ...mistralInspection,
          status: "missing_runner",
          runner: "uvx",
        }),
      ),
    );
  });

  it.effect("reads the MiniMax plan's windows with the key the instance signs in with", () => {
    const calls: Array<string | null> = [];
    const fetch: typeof globalThis.fetch = async (input, init) => {
      expect(String(input)).toBe("https://www.minimax.io/v1/token_plan/remains");
      expect(init?.redirect).toBe("error");
      calls.push(new Headers(init?.headers).get("authorization"));
      return Response.json({
        model_remains: [
          {
            model_name: "general",
            start_time: 1796332946029,
            end_time: 1796350946029,
            current_interval_remaining_percent: 80,
            weekly_start_time: 1796332946029,
            weekly_end_time: 1796937746029,
            current_weekly_remaining_percent: 95,
          },
        ],
        base_resp: { status_code: 0, status_msg: "success" },
      });
    };
    return Effect.gen(function* () {
      const instance = yield* AcpRegistryDriver.create({
        instanceId: ProviderInstanceId.make("acpRegistry_minimax"),
        displayName: "MiniMax Code",
        enabled: true,
        environment: [{ name: "MCODE_PROVIDER_API_KEY", value: "fake-plan-key", sensitive: true }],
        config: decodeSettings({ agentId: "minimax-code" }),
      });
      const pending = yield* instance.snapshot.streamChanges.pipe(
        Stream.filter(({ usageLimits }) => usageLimits?.windows.length === 2),
        Stream.runHead,
        Effect.map((snapshot) => Option.getOrThrow(snapshot).usageLimits),
        Effect.forkScoped({ startImmediately: true }),
      );
      const current = (yield* instance.snapshot.getSnapshot).usageLimits;
      const live = current?.windows.length === 2 ? current : yield* Fiber.join(pending);
      expect(live?.windows.map(({ id, kind, usedPercent }) => ({ id, kind, usedPercent }))).toEqual(
        [
          { id: "general:session", kind: "session", usedPercent: 20 },
          { id: "general:weekly", kind: "weekly", usedPercent: 5 },
        ],
      );
      expect(calls).toEqual(["Bearer fake-plan-key"]);
      // Its data folder is SSHCode's own, with data contribution off before mcode first runs.
      const host = yield* ProviderHost.ProviderHost;
      const fs = yield* FileSystem.FileSystem;
      expect(
        yield* fs.readFileString(
          `${host.paths.stateDir}/minimax-code/acpRegistry_minimax/config.yaml`,
        ),
      ).toBe("dataContribution:\n  enabled: false\n");
    }).pipe(
      Effect.provideService(FetchHttpClient.Fetch, fetch),
      Effect.provide(TestProviderHost.layer({ runBackgroundWork: false })),
      Effect.provideService(
        AcpRegistrySupport.AcpRegistryCatalog,
        catalogWithInspection({
          agentId: "minimax-code",
          version: "0.8.2",
          distribution: "npx",
          status: "missing_runner",
          runner: "npx",
        }),
      ),
    );
  });

  it.effect("reports the Mistral key requirement without making a billing request", () =>
    Effect.gen(function* () {
      const instance = yield* AcpRegistryDriver.create({
        instanceId: ProviderInstanceId.make("acpRegistry_mistral-vibe"),
        displayName: "Mistral Vibe",
        enabled: true,
        environment: [{ name: "MISTRAL_API_KEY", value: "", sensitive: true }],
        config: decodeSettings({
          source: "local",
          commandPath: "vibe-acp",
          agentId: "mistral-vibe",
        }),
      });
      const pending = yield* instance.snapshot.streamChanges.pipe(
        Stream.filter((snapshot) => snapshot.usageLimits?.requiredApiKey !== undefined),
        Stream.runHead,
        Effect.forkScoped({ startImmediately: true }),
      );
      const current = yield* instance.snapshot.getSnapshot;
      const snapshot = current.usageLimits?.requiredApiKey
        ? current
        : Option.getOrThrow(yield* Fiber.join(pending));
      expect(snapshot.usageLimits).toMatchObject({
        requiredApiKey: "MISTRAL_API_KEY",
        windows: [],
        unavailable: {
          reason: "unsupported",
          message: "A Mistral API key is needed to report limits.",
        },
        externalUsage: { url: "https://admin.mistral.ai/subscription" },
      });
    }).pipe(
      Effect.provideService(FetchHttpClient.Fetch, () => {
        throw new Error("Billing must not be read without a key");
      }),
      Effect.provideService(
        AcpRegistrySupport.AcpRegistryCatalog,
        catalogWithInspection({
          ...mistralInspection,
          status: "missing_runner",
          runner: "uvx",
        }),
      ),
    ),
  );

  it.effect("re-reads the saved Mistral key without exposing it to the ACP child", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "acp-mistral-" });
      const agent = `${directory}/agent.mjs`;
      const models = `${directory}/models.json`;
      const environmentCheck = `${directory}/environment-check`;
      yield* fileSystem.writeFileString(
        agent,
        `${fakeAgentSource}
appendFileSync(${JSON.stringify(environmentCheck)}, String(Object.hasOwn(process.env, "MISTRAL_API_KEY")) + "\\n");
`,
      );
      yield* fileSystem.writeFileString(models, JSON.stringify(["mistral-model"]));

      const savedKey = yield* Ref.make<Redacted.Redacted<string> | undefined>(undefined);
      const missingRunner = {
        ...mistralInspection,
        status: "missing_runner",
        runner: "uvx",
      } as const;
      const calls: Array<string | null> = [];
      const fetch = mistralBillingFetch((_, authorization) => calls.push(authorization));
      const instance = yield* AcpRegistryDriver.create({
        instanceId: ProviderInstanceId.make("acpRegistry_mistral-vibe"),
        displayName: "Mistral Vibe",
        enabled: true,
        environment: [],
        config: decodeSettings({ agentId: "mistral-vibe" }),
      }).pipe(
        Effect.provide(
          TestProviderHost.layer({
            runBackgroundWork: false,
            savedApiKey: (name: string) =>
              name === "MISTRAL_API_KEY" ? Ref.get(savedKey) : Effect.undefined,
          }),
        ),
        Effect.provideService(HostProcess.Environment, {}),
        Effect.provideService(FetchHttpClient.Fetch, fetch),
        Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, {
          ...catalogWithInspection(missingRunner),
          inspect: () =>
            Ref.get(savedKey).pipe(
              Effect.map((key) =>
                key === undefined
                  ? missingRunner
                  : { ...mistralInspection, status: "ready" as const },
              ),
            ),
          resolve: (_, _cwd, env) =>
            Effect.succeed({
              distribution: "uvx" as const,
              spawn: {
                command: process.execPath,
                args: [agent, models],
                env: env ?? {},
                extendEnv: false,
              },
            }),
          maintenance: () =>
            Effect.succeed({
              provider: ProviderDriverKind.make("acpRegistry"),
              packageName: null,
              update: null,
              latestVersion: null,
            }),
        }),
      );
      const refresh = instance.snapshot.refresh.pipe(
        Effect.provideService(FetchHttpClient.Fetch, fetch),
      );
      const nextSnapshot = (matches: (snapshot: ServerProvider) => boolean) =>
        instance.snapshot.streamChanges.pipe(
          Stream.filter(matches),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
          Effect.forkScoped({ startImmediately: true }),
        );

      const pending = yield* nextSnapshot(
        (snapshot) => snapshot.usageLimits?.requiredApiKey !== undefined,
      );
      const initial = yield* instance.snapshot.getSnapshot;
      if (initial.usageLimits?.requiredApiKey === undefined) yield* Fiber.join(pending);
      expect(calls).toEqual([]);

      const discovered = yield* nextSnapshot((snapshot) =>
        snapshot.models.some(({ slug }) => slug === "mistral-model"),
      );
      const firstReading = yield* nextSnapshot(
        ({ usageLimits }) =>
          usageLimits?.windows.length === 2 || usageLimits?.unavailable?.reason === "probeFailed",
      );
      yield* Ref.set(savedKey, Redacted.make("fake-saved-key"));
      yield* refresh;
      const first = yield* Fiber.join(firstReading);
      expect(first.usageLimits?.windows).toHaveLength(2);
      yield* Fiber.join(discovered);
      expect(JSON.stringify(first)).not.toContain("fake-saved-key");
      expect(calls).toEqual(["Bearer fake-saved-key", "Bearer fake-saved-key"]);
      const fingerprint = first.usageLimits?.credentialFingerprint;
      expect(fingerprint).toMatch(/^[a-f\d]{64}$/u);

      const rotation = yield* nextSnapshot((snapshot) => {
        const nextFingerprint = snapshot.usageLimits?.credentialFingerprint;
        return nextFingerprint !== undefined && nextFingerprint !== fingerprint;
      });
      yield* Ref.set(savedKey, Redacted.make("fake-rotated-key"));
      yield* refresh;
      yield* Fiber.join(rotation);
      expect(calls.slice(2)).toEqual(["Bearer fake-rotated-key", "Bearer fake-rotated-key"]);

      const expired = yield* nextSnapshot(
        (snapshot) => snapshot.usageLimits?.requiredApiKey !== undefined,
      );
      yield* Ref.set(savedKey, undefined);
      yield* refresh;
      expect((yield* Fiber.join(expired)).usageLimits).toMatchObject({
        requiredApiKey: "MISTRAL_API_KEY",
        windows: [],
        unavailable: { reason: "unsupported" },
      });
      expect(calls).toHaveLength(4);
      const childEnvironments = (yield* fileSystem.readFileString(environmentCheck))
        .trim()
        .split("\n");
      expect(new Set(childEnvironments)).toEqual(new Set(["false"]));
    }),
  );

  it.effect(
    "seeds auth methods from a single discovery probe and backs off background failures until explicit refresh",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const directory = yield* fileSystem.makeTempDirectoryScoped({
            prefix: "acp-driver-backoff-",
          });
          const agentPath = path.join(directory, "agent.mjs");
          const modePath = path.join(directory, "mode.txt");
          const spawnsPath = path.join(directory, "spawns.log");
          yield* fileSystem.writeFileString(modePath, "fail");
          yield* fileSystem.writeFileString(spawnsPath, "");
          yield* fileSystem.writeFileString(
            agentPath,
            `
import { appendFileSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
appendFileSync(process.argv[3], "spawn\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method } = JSON.parse(line);
  if (id === undefined) return;
  if (method === "initialize") {
    send({
      id,
      result: {
        protocolVersion: 1,
        agentCapabilities: {},
        authMethods: [{ id: "browser", name: "Browser", type: "agent" }],
      },
    });
  } else if (method === "session/new") {
    const mode = readFileSync(process.argv[2], "utf8").trim();
    if (mode === "fail") {
      send({ id, error: { code: -32603, message: "temporary probe failure" } });
    } else {
      send({
        id,
        result: {
          sessionId: "probe-session",
          models: {
            currentModelId: "recovered-model",
            availableModels: [{ modelId: "recovered-model", name: "Recovered" }],
          },
        },
      });
    }
  } else {
    send({ id, result: {} });
  }
});
`,
          );

          const instance = yield* AcpRegistryDriver.create({
            instanceId: ProviderInstanceId.make("acpRegistry_local_backoff_test"),
            displayName: "Local ACP",
            enabled: true,
            environment: [],
            config: decodeSettings({ source: "local", commandPath: process.execPath }),
          }).pipe(
            Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, {
              ...catalogWithInspection({
                status: "ready",
                agentId: "",
                version: null,
                distribution: "local",
              }),
              resolve: () =>
                Effect.succeed({
                  distribution: "local" as const,
                  spawn: { command: process.execPath, args: [agentPath, modePath, spawnsPath] },
                }),
              maintenance: () =>
                Effect.succeed({
                  provider: ProviderDriverKind.make("acpRegistry"),
                  packageName: null,
                  update: null,
                  latestVersion: null,
                }),
            }),
          );

          const countSpawns = fileSystem
            .readFileString(spawnsPath)
            .pipe(Effect.map((content) => content.trim().split("\n").filter(Boolean).length));

          // Wait for startup failure to land and auth methods to be seeded from that single spawn.
          const firstFailed = yield* instance.snapshot.streamChanges.pipe(
            Stream.filter((snapshot) => snapshot.status === "warning"),
            Stream.runHead,
            Effect.forkScoped({ startImmediately: true }),
          );
          yield* Fiber.join(firstFailed);
          const authState = yield* instance.auth!.subscribe("owner").pipe(
            Stream.filter((state) => (state.methods?.length ?? 0) > 0),
            Stream.runHead,
            Effect.map(Option.getOrThrow),
          );
          expect(authState.methods?.[0]?.id).toBe("browser");
          expect(yield* countSpawns).toBe(1);

          // Background refresh during failure backoff must not spawn another ACP process.
          const backedOffPublished = yield* instance.snapshot.streamChanges.pipe(
            Stream.filter((snapshot) => snapshot.status === "warning"),
            Stream.runHead,
            Effect.forkScoped({ startImmediately: true }),
          );
          yield* instance.snapshot.refreshBackground!;
          const oneFailure = Option.getOrThrow(yield* Fiber.join(backedOffPublished));
          expect(yield* countSpawns).toBe(1);
          // One failure may be a busy computer: the check still counts as under way.
          expect(oneFailure.refreshing).toBe(true);

          // It failed again when asked: the person sees why, and not "refreshing" for good.
          const failedAgain = yield* instance.snapshot.streamChanges.pipe(
            Stream.filter((snapshot) => snapshot.status === "warning" && !snapshot.refreshing),
            Stream.runHead,
            Effect.forkScoped({ startImmediately: true }),
          );
          yield* instance.snapshot.refresh;
          expect(Option.getOrThrow(yield* Fiber.join(failedAgain)).message).toBeTruthy();
          expect(yield* countSpawns).toBe(2);

          // The Refresh button also drops what is cached. That is no new start: the reason stays.
          const failedForButton = yield* instance.snapshot.streamChanges.pipe(
            Stream.filter((snapshot) => snapshot.status === "warning"),
            Stream.runHead,
            Effect.forkScoped({ startImmediately: true }),
          );
          yield* instance.invalidateCaches!;
          yield* instance.snapshot.refresh;
          expect(Option.getOrThrow(yield* Fiber.join(failedForButton)).refreshing).toBeUndefined();
          const spawnsBeforeRecovery = yield* countSpawns;

          // Once the agent recovers, an explicit manual refresh clears backoff and retries immediately.
          yield* fileSystem.writeFileString(modePath, "ok");
          const recovered = yield* instance.snapshot.streamChanges.pipe(
            Stream.filter(
              (snapshot) =>
                snapshot.status === "ready" &&
                snapshot.models.some((model) => model.slug === "recovered-model"),
            ),
            Stream.runHead,
            Effect.forkScoped({ startImmediately: true }),
          );
          yield* instance.snapshot.refresh;
          expect(Option.isSome(yield* Fiber.join(recovered))).toBe(true);
          // One spawn for each check that was due or asked for (0 duplicate auth spawns).
          expect(yield* countSpawns).toBe(spawnsBeforeRecovery + 1);
        }),
      ),
  );
});

it.effect(
  "re-probes Devin models automatically when its plan or sign-in changes without extra polling when unchanged",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "acp-devin-plan-refresh-",
        });
        const cliCacheDir = path.join(directory, "cache", "devin", "cli");
        const dataDir = path.join(directory, "data", "devin");
        yield* fileSystem.makeDirectory(cliCacheDir, { recursive: true });
        yield* fileSystem.makeDirectory(dataDir, { recursive: true });

        const credentialsPath = path.join(dataDir, "credentials.toml");
        yield* fileSystem.writeFileString(credentialsPath, "initial-login");

        const agentPath = path.join(directory, "devin-agent.mjs");
        const modelsPath = path.join(directory, "models.json");
        const spawnsPath = path.join(directory, "spawns.log");
        yield* fileSystem.writeFileString(modelsPath, JSON.stringify(["swe-2-flash-medium"]));
        yield* fileSystem.writeFileString(spawnsPath, "");
        yield* fileSystem.writeFileString(
          agentPath,
          `
import { appendFileSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method } = JSON.parse(line);
  if (id === undefined) return;
  if (method === "initialize") {
    send({ id, result: { protocolVersion: 1, agentCapabilities: {} } });
  } else if (method === "session/new") {
    appendFileSync(process.argv[3], "discover\\n");
    const models = JSON.parse(readFileSync(process.argv[2], "utf8"));
    send({
      id,
      result: {
        sessionId: "devin-probe",
        configOptions: [
          {
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: models[0],
            options: models.map((value) => ({ value, name: value })),
          },
        ],
      },
    });
    send({
      method: "session/update",
      params: {
        sessionId: "devin-probe",
        update: { sessionUpdate: "available_commands_update", availableCommands: [] },
      },
    });
  } else {
    send({ id, result: {} });
  }
});
`,
        );

        const encodeVarint = (value: bigint) => {
          const bytes: number[] = [];
          let remaining = value < 0n ? BigInt.asUintN(64, value) : value;
          while (remaining >= 0x80n) {
            bytes.push(Number((remaining & 0x7fn) | 0x80n));
            remaining >>= 7n;
          }
          bytes.push(Number(remaining));
          return bytes;
        };
        const varintField = (num: number, value: bigint | number) => [
          ...encodeVarint(BigInt(num << 3)),
          ...encodeVarint(BigInt(value)),
        ];
        const bytesField = (num: number, bytes: ReadonlyArray<number> | Uint8Array) => [
          ...encodeVarint(BigInt((num << 3) | 2)),
          ...encodeVarint(BigInt(bytes.length)),
          ...bytes,
        ];
        const writeUserStatus = (input: {
          readonly filename: string;
          readonly fetchedAtSecs: number;
          readonly planName: string;
          readonly dailyRemaining: number;
          readonly weeklyRemaining: number;
        }) => {
          const planInfo = bytesField(2, Buffer.from(input.planName, "utf8"));
          const planStatus = [
            ...bytesField(1, planInfo),
            ...varintField(14, input.dailyRemaining),
            ...varintField(15, input.weeklyRemaining),
            ...varintField(17, 1795248000),
            ...varintField(18, 1795334400),
          ];
          const payload = Uint8Array.from([...varintField(1, 1), ...bytesField(13, planStatus)]);
          return fileSystem.writeFileString(
            path.join(cliCacheDir, input.filename),
            JSON.stringify({
              version: 1,
              fetched_at_secs: input.fetchedAtSecs,
              payload: Buffer.from(payload).toString("base64"),
            }),
          );
        };

        const baseSecs = 1795232000;
        yield* TestClock.setTime(baseSecs * 1000);
        yield* writeUserStatus({
          filename: "user_status.planA.bin",
          fetchedAtSecs: baseSecs - 5,
          planName: "Free",
          dailyRemaining: 100,
          weeklyRemaining: 100,
        });

        const instance = yield* AcpRegistryDriver.create({
          instanceId: ProviderInstanceId.make("acpRegistry_devin"),
          displayName: "Devin",
          enabled: true,
          environment: [
            { name: "XDG_CACHE_HOME", value: path.join(directory, "cache"), sensitive: false },
            { name: "XDG_DATA_HOME", value: path.join(directory, "data"), sensitive: false },
          ],
          config: decodeSettings({ source: "local", commandPath: "devin", agentId: "devin" }),
        }).pipe(
          Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, {
            ...catalogWithInspection({
              status: "ready",
              agentId: "devin",
              version: null,
              distribution: "local",
            }),
            resolve: () =>
              Effect.succeed({
                distribution: "local" as const,
                spawn: { command: process.execPath, args: [agentPath, modelsPath, spawnsPath] },
              }),
            maintenance: () =>
              Effect.succeed({
                provider: ProviderDriverKind.make("acpRegistry"),
                packageName: null,
                update: null,
                latestVersion: null,
              }),
          }),
        );

        const countDiscoveries = fileSystem
          .readFileString(spawnsPath)
          .pipe(Effect.map((content) => content.trim().split("\n").filter(Boolean).length));

        const initialReady = yield* instance.snapshot.streamChanges.pipe(
          Stream.filter(
            (snapshot) =>
              snapshot.status === "ready" &&
              snapshot.models.some((model) => model.slug === "swe-2-flash-medium"),
          ),
          Stream.runHead,
          Effect.forkScoped({ startImmediately: true }),
        );
        const current = yield* instance.snapshot.getSnapshot;
        if (!current.models.some((model) => model.slug === "swe-2-flash-medium")) {
          yield* Fiber.join(initialReady);
        }
        expect(yield* countDiscoveries).toBe(1);

        // Routine usage change on the same plan: no extra discovery probe.
        yield* TestClock.adjust("2 minutes");
        const afterUsageSecs = Math.floor((yield* Clock.currentTimeMillis) / 1000);
        yield* writeUserStatus({
          filename: "user_status.planA2.bin",
          fetchedAtSecs: afterUsageSecs - 2,
          planName: "Free",
          dailyRemaining: 80,
          weeklyRemaining: 90,
        });
        yield* instance.snapshot.refreshUsageLimits!;
        yield* instance.snapshot.refreshBackground!;
        expect(yield* countDiscoveries).toBe(1);

        // Plan renewal updates user_status with a new plan: refreshUsageLimits triggers one re-probe.
        yield* fileSystem.writeFileString(
          modelsPath,
          JSON.stringify(["swe-2-1-medium", "swe-2-high", "swe-2-flash-medium"]),
        );
        const renewed = yield* instance.snapshot.streamChanges.pipe(
          Stream.filter((snapshot) =>
            snapshot.models.some((model) => model.slug === "swe-2-1-medium"),
          ),
          Stream.runHead,
          Effect.forkScoped({ startImmediately: true }),
        );
        yield* TestClock.adjust("2 minutes");
        const renewedSecs = Math.floor((yield* Clock.currentTimeMillis) / 1000);
        yield* writeUserStatus({
          filename: "user_status.planB.bin",
          fetchedAtSecs: renewedSecs - 2,
          planName: "Max",
          dailyRemaining: 100,
          weeklyRemaining: 100,
        });
        yield* instance.snapshot.refreshUsageLimits!;
        const renewedSnapshot = Option.getOrThrow(yield* Fiber.join(renewed));
        expect(renewedSnapshot.models.map((model) => model.slug)).toEqual([
          "swe-2-1-medium",
          "swe-2-high",
          "swe-2-flash-medium",
        ]);
        expect(yield* countDiscoveries).toBe(2);

        // Sign-in change (credentials.toml modified) triggers a fresh discovery probe within 30s.
        yield* fileSystem.writeFileString(
          modelsPath,
          JSON.stringify(["swe-2-1-medium", "claude-opus-5-6-medium"]),
        );
        const signedIn = yield* instance.snapshot.streamChanges.pipe(
          Stream.filter((snapshot) =>
            snapshot.models.some((model) => model.slug === "claude-opus-5-6-medium"),
          ),
          Stream.runHead,
          Effect.forkScoped({ startImmediately: true }),
        );
        yield* fileSystem.writeFileString(credentialsPath, "switched-account-login");
        yield* TestClock.adjust("30 seconds");
        const signedInSnapshot = Option.getOrThrow(yield* Fiber.join(signedIn));
        expect(signedInSnapshot.models.map((model) => model.slug)).toEqual([
          "swe-2-1-medium",
          "claude-opus-5-6-medium",
        ]);
        expect(yield* countDiscoveries).toBe(3);
      }),
    ).pipe(Effect.provide(driverLayer)),
);
