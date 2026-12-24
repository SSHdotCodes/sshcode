import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import { makeManualOnlyProviderMaintenanceCapabilities } from "@t3tools/provider-core/server/maintenanceResolver";
import * as ProviderRegistry from "./ProviderRegistry.ts";
import * as ProviderInstanceRegistry from "./ProviderInstanceRegistry.ts";
import * as ModelManifest from "./ModelManifest.ts";
import * as ServerConfig from "../config.ts";
import * as HarnessDefaultsService from "../harnessDefaults/HarnessDefaultsService.ts";
import { describe, expect, it } from "@effect/vitest";
import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import {
  nativeHarnessModelSelection,
  resolveNewChatModelSelection,
} from "@t3tools/shared/projectSettings";
import { getProviderOptionCurrentValue } from "@t3tools/shared/model";
import { applyNativeModelDefaults } from "./nativeModelDefaults.ts";
import { applyHarnessDefaults, resolveTurnModelSelection } from "./harnessDefaults.ts";

const id = ProviderInstanceId.make("codex");
function codexModel(slug: string, levels: string[], currentValue: string) {
  return {
    slug,
    name: slug,
    isCustom: false,
    capabilities: {
      optionDescriptors: [
        {
          id: "reasoningEffort",
          label: "Effort",
          type: "select" as const,
          currentValue,
          options: levels.map((id) => ({
            id,
            label: id,
            ...(id === currentValue ? { isDefault: true } : {}),
          })),
        },
      ],
    },
  };
}
const catalog = ["catalog", "native", "app"].map((slug) => ({
  ...codexModel(slug, ["low", "high", "xhigh"], "low"),
  ...(slug === "catalog" ? { isDefault: true } : {}),
}));
const provider: ServerProvider = {
  instanceId: id,
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-10-15T00:00:00Z",
  slashCommands: [],
  skills: [],
  models: applyNativeModelDefaults(catalog, {
    model: "native",
    options: { reasoningEffort: "high" },
  }),
};

describe("harness defaults projection", () => {
  it("runs a model at the user's level on a plan that names it differently", () => {
    const route = (driver: string, slug: string, levels = ["low", "medium", "high", "xhigh"]) => {
      const { capabilities, ...model } = codexModel(slug, levels, "medium");
      const [descriptor] = capabilities.optionDescriptors;
      return {
        ...provider,
        instanceId: ProviderInstanceId.make(driver),
        driver: ProviderDriverKind.make(driver),
        models: [
          {
            ...model,
            capabilities: { optionDescriptors: [{ ...descriptor!, id: "thought_level" }] },
          },
        ],
      } satisfies ServerProvider;
    };
    const astra = {
      ...provider,
      models: [codexModel("gpt-6.3-astra", ["medium", "xhigh", "persistent"], "xhigh")],
    };
    const levelOf = (
      raw: ServerProvider,
      home: ServerProvider = astra,
      defaults: Parameters<typeof applyHarnessDefaults>[1] = { harnesses: {} },
    ) => {
      const model = raw.models[0]!.slug;
      const selection = { instanceId: raw.instanceId, model };
      const sent = resolveTurnModelSelection(selection, [raw, home], defaults)?.options?.[0]?.value;
      const shown = applyHarnessDefaults([raw, home], defaults)[0]!.models[0]!.capabilities
        ?.optionDescriptors?.[0];
      expect(shown && getProviderOptionCurrentValue(shown)).toBe(sent ?? "medium");
      return sent;
    };
    // What Codex itself is set to, under Devin's and OpenRouter's names for the model.
    expect(levelOf(route("acpRegistry", "gpt-6-3-astra-medium"))).toBe("xhigh");
    expect(levelOf(route("opencode", "openrouter/openai/gpt-6.3-astra"))).toBe("xhigh");
    // A level picked for the model comes first, and one set for this plan before that.
    const picked = { "gpt-6.3-astra": { value: "high", pickedAt: 1 } };
    const devin = route("acpRegistry", "gpt-6-3-astra-medium");
    expect(levelOf(devin, astra, { harnesses: {}, modelEfforts: picked })).toBe("high");
    expect(
      levelOf(devin, astra, {
        harnesses: { [devin.instanceId]: { options: { thought_level: "low" } } },
        modelEfforts: picked,
      }),
    ).toBe("low");
    // Another version, a level the plan lacks and a special mode leave the plan's own default.
    expect(levelOf(route("acpRegistry", "gpt-6-2-astra-medium"))).toBeUndefined();
    expect(
      levelOf(route("acpRegistry", "gpt-6-3-astra-medium", ["low", "medium"])),
    ).toBeUndefined();
    const special = {
      ...provider,
      models: [codexModel("gpt-6.3-astra", ["persistent"], "persistent")],
    };
    expect(levelOf(devin, special)).toBeUndefined();
  });

  it("requires an explicit mode if the model offers no ranked effort", () => {
    const instanceId = provider.instanceId;
    const model = "modes-only";
    const mode = { id: "reasoningEffort", value: "persistent" };
    const providers = [{ ...provider, models: [codexModel(model, [mode.value], mode.value)] }];
    const defaults = { harnesses: {} };
    const selection = { instanceId, model };
    expect(resolveTurnModelSelection(selection, providers, defaults)).toBeNull();
    const explicit = { ...selection, options: [mode] };
    const [projected] = applyHarnessDefaults(providers, defaults);
    const descriptor = projected?.models[0]?.capabilities?.optionDescriptors?.[0];
    expect(getProviderOptionCurrentValue(descriptor, selection, explicit)).toBeUndefined();
    expect(resolveTurnModelSelection(explicit, providers, defaults)).toBe(explicit);
    expect(
      resolveTurnModelSelection(selection, providers, {
        ...defaults,
        modelEfforts: { [model]: { value: mode.value, pickedAt: 1 } },
      }),
    ).toEqual(explicit);
  });

  it("uses the same Astra level in the picker and at delivery, even with a cached special default", () => {
    const model = "gpt-6.3-astra";
    const speed = { id: "serviceTier", value: "priority" };
    const effort = (value: string) => ({ id: "reasoningEffort", value });
    const instanceId = ProviderInstanceId.make("codex_work");
    const cached = codexModel(
      model,
      ["persistent", "low", "medium", "high", "xhigh"],
      "persistent",
    );
    const raw: ServerProvider = {
      ...provider,
      instanceId,
      models: [
        {
          ...cached,
          isDefault: true,
          capabilities: {
            optionDescriptors: [
              ...cached.capabilities.optionDescriptors,
              {
                type: "select",
                label: "Speed",
                id: speed.id,
                options: [{ id: speed.value, label: "Fast" }],
              },
            ],
          },
        },
      ],
    };
    const stale = { instanceId, model, options: [speed, effort("persistent")] };
    for (const [personal, harness, expected, source] of [
      [undefined, "xhigh", "xhigh", "harness"],
      ["high", "xhigh", "high", "personal"],
      ["persistent", "xhigh", "persistent", "personal"],
      [null, "xhigh", "xhigh", "harness"],
      ["retired", "xhigh", "xhigh", "harness"],
      [undefined, "retired", "medium", "native"],
      [undefined, undefined, "medium", "native"],
    ] as const) {
      const defaults = {
        harnesses: harness ? { [instanceId]: { options: { reasoningEffort: harness } } } : {},
        ...(personal === undefined
          ? {}
          : { modelEfforts: { [model]: { value: personal, pickedAt: 1 } } }),
      };
      const providers = applyHarnessDefaults([raw], defaults);
      const descriptor = providers[0]!.models[0]!.capabilities!.optionDescriptors![0]!;
      expect(descriptor).toMatchObject({
        currentValue: expected,
        effortSource: source,
        nativeValue: "medium",
      });
      expect(providers[0]!.nativeModelDefaults?.options?.reasoningEffort).toBe("medium");
      const draft = resolveNewChatModelSelection({
        providers,
        stickyActiveProvider: instanceId,
        stickyModelSelectionByProvider: { [instanceId]: stale },
      });
      expect(draft).toEqual({ instanceId, model, options: [speed] });
      expect(getProviderOptionCurrentValue(descriptor, draft, stale)).toBe(expected);
      expect(resolveTurnModelSelection(draft!, [raw], defaults)?.options).toEqual([
        speed,
        effort(expected),
      ]);
      expect(resolveTurnModelSelection(stale, [raw], defaults)).toBe(stale);
    }
  });

  it("applies a personal model level to every account before harness defaults, preserving explicit levels and other options", () => {
    const model = "gemini-4-neon";
    const agy = ProviderDriverKind.make("antigravity");
    const rows = ["antigravity", "agy_2"].map((instance) => ({
      ...provider,
      driver: agy,
      instanceId: ProviderInstanceId.make(instance),
      models: [model, "other", "unsupported"].map((slug) => ({
        name: slug,
        slug,
        isCustom: false,
        capabilities: {
          optionDescriptors: [
            {
              id: "thought_level",
              role: "reasoning" as const,
              label: "Thinking",
              type: "select" as const,
              currentValue: "medium",
              options: (slug === "unsupported" ? ["medium"] : ["medium", "high", "xhigh"]).map(
                (id) => ({ id, label: id }),
              ),
            },
          ],
        },
      })),
    }));
    const defaults = {
      harnesses: { [rows[0]!.instanceId]: { options: { thought_level: "xhigh" } } },
      modelEfforts: {
        [model]: { value: "high", pickedAt: 50 },
        unsupported: { value: "high", pickedAt: 20 },
      },
    };
    const projected = applyHarnessDefaults(rows, defaults);
    const otherOption = { id: "mode", value: "default" };
    for (const item of projected) {
      const selection = { instanceId: item.instanceId, model, options: [otherOption] };
      expect(item.models[0]?.capabilities?.optionDescriptors?.[0]).toMatchObject({
        currentValue: "high",
        nativeValue: "medium",
        effortSource: "personal",
      });
      expect(resolveTurnModelSelection(selection, rows, defaults)?.options).toEqual([
        otherOption,
        { id: "thought_level", value: "high" },
      ]);
      const explicit = {
        ...selection,
        options: [otherOption, { id: "thought_level", value: "xhigh" }],
      };
      expect(resolveTurnModelSelection(explicit, rows, defaults)).toBe(explicit);
      expect(
        resolveTurnModelSelection({ ...selection, model: "unsupported" }, rows, defaults)?.options,
      ).toEqual([otherOption]);
    }
    expect(projected[0]?.models[0]?.capabilities?.optionDescriptors?.[0]).toMatchObject({
      effortSource: "personal",
      currentValue: "high",
      harnessValue: "xhigh",
    });
    const reset = applyHarnessDefaults(rows, {
      harnesses: defaults.harnesses,
      modelEfforts: { [model]: { value: null, pickedAt: 60 } },
    });
    expect(reset[0]?.models[0]?.capabilities?.optionDescriptors?.[0]).toMatchObject({
      effortSource: "harness",
      currentValue: "xhigh",
    });
    expect(reset[1]?.models[0]?.capabilities?.optionDescriptors?.[0]).toMatchObject({
      effortSource: "native",
      currentValue: "medium",
    });
    expect(projected[0]?.models[1]?.capabilities?.optionDescriptors?.[0]).toMatchObject({
      currentValue: "xhigh",
      effortSource: "harness",
    });
    expect(projected[1]?.models[1]?.capabilities?.optionDescriptors?.[0]).toMatchObject({
      currentValue: "medium",
    });
    expect(rows[0]?.models[0]?.capabilities?.optionDescriptors?.[0]?.currentValue).toBe("medium");
  });

  it("applies app > native > catalog and restores native defaults on reset without changing the cache", () => {
    const [applied] = applyHarnessDefaults([provider], {
      defaultHarness: id,
      harnesses: { [id]: { model: "app", options: { reasoningEffort: "xhigh" } } },
    });
    expect(applied?.nativeModelDefaults).toEqual({
      model: "native",
      options: { reasoningEffort: "high" },
    });
    expect(applied?.models[0]?.capabilities?.optionDescriptors?.[0]).toMatchObject({
      currentValue: "xhigh",
      nativeValue: "high",
    });
    expect(nativeHarnessModelSelection([applied!], null)).toEqual({
      instanceId: id,
      model: "app",
    });
    expect(provider.models.find((model) => model.isDefault)?.slug).toBe("native");
    const [reset] = applyHarnessDefaults([provider], { harnesses: {} });
    expect(nativeHarnessModelSelection([reset!], { instanceId: id, model: "app" })).toEqual({
      instanceId: id,
      model: "native",
    });
    const [fallback] = applyHarnessDefaults([{ ...provider, models: catalog }], { harnesses: {} });
    expect(fallback?.models.find((model) => model.isDefault)?.slug).toBe("catalog");
  });
  it("ignores unknown models, unknown options, and unsupported choices", () => {
    const [snapshot] = applyHarnessDefaults([provider], {
      harnesses: {
        [id]: { model: "gone", options: { reasoningEffort: "unlimited", unknown: "high" } },
      },
    });
    expect(snapshot?.models.find((model) => model.isDefault)?.slug).toBe("native");
    expect(snapshot?.models[0]?.capabilities?.optionDescriptors?.[0]).toMatchObject({
      currentValue: "high",
      nativeValue: "high",
    });
  });
});

it.effect(
  "republishes cached provider defaults immediately without probing and shares the RPC service instance",
  () =>
    Effect.gen(function* () {
      const refreshes = yield* Ref.make(0);
      const source: ProviderInstance = {
        instanceId: id,
        driverKind: provider.driver,
        enabled: true,
        displayName: undefined,
        continuationIdentity: { driverKind: provider.driver, continuationKey: "test:codex" },
        snapshot: {
          getSnapshot: Effect.succeed(provider),
          refresh: Ref.update(refreshes, (count) => count + 1).pipe(Effect.as(provider)),
          streamChanges: Stream.never,
          applyUsageLimits: () => Effect.void,
          resolveMaintenance: () =>
            Effect.succeed(
              makeManualOnlyProviderMaintenanceCapabilities({
                provider: provider.driver,
                packageName: null,
              }),
            ),
        },
        orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
        textGeneration: {} as ProviderInstance["textGeneration"],
      };
      const instanceRegistry = Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
        getInstance: () => Effect.succeed(source),
        listInstances: Effect.succeed([source]),
        listUnavailable: Effect.succeed([]),
        streamChanges: Stream.never,
        subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), PubSub.subscribe),
      });
      yield* Effect.gen(function* () {
        const registry = yield* ProviderRegistry.ProviderRegistry;
        const defaults = yield* HarnessDefaultsService.HarnessDefaultsService;
        expect(
          (yield* registry.getProviders)[0]?.models.find((model) => model.isDefault)?.slug,
        ).toBe("native");
        const updates = yield* registry.streamChanges.pipe(
          Stream.take(1),
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* Effect.yieldNow;
        yield* defaults.update({
          defaultHarness: id,
          harnesses: { [id]: { model: "app", options: { reasoningEffort: "xhigh" } } },
        });
        const snapshots = yield* Fiber.join(updates);
        expect(snapshots[0]?.[0]?.models.find((model) => model.isDefault)?.slug).toBe("app");
        expect((yield* registry.getProviders)[0]?.isHarnessDefault).toBe(true);
        const selection = { instanceId: id, model: "app" };
        expect((yield* registry.resolveTurnModelSelection(selection))?.options).toEqual([
          { id: "reasoningEffort", value: "xhigh" },
        ]);
        yield* defaults.update({ harnesses: { [id]: { options: { reasoningEffort: "low" } } } });
        expect((yield* registry.resolveTurnModelSelection(selection))?.options).toEqual([
          { id: "reasoningEffort", value: "low" },
        ]);
        yield* defaults.update({ harnesses: { [id]: null } });
        expect((yield* registry.resolveTurnModelSelection(selection))?.options).toEqual([
          { id: "reasoningEffort", value: "high" },
        ]);
        expect(yield* Ref.get(refreshes)).toBe(0);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(ProviderRegistry.layer, HarnessDefaultsService.layer).pipe(
            Layer.provide(instanceRegistry),
            Layer.provide(ModelManifest.layerTest),
            Layer.provide(
              ServerConfig.layerTest(process.cwd(), { prefix: "harness-snapshot-test-" }),
            ),
            Layer.provide(NodeServices.layer),
          ),
        ),
      );
    }).pipe(Effect.scoped),
);
