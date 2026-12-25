import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type {
  ModelCapabilities,
  SelectProviderOptionDescriptor,
  ServerProviderModel,
} from "@t3tools/contracts";
import { cachedConfigFixture } from "./server-config-cache.test-fixtures";
import {
  decodeStoredServerConfig,
  encodeStoredServerConfig,
  isValidModel,
  StoredServerConfig,
} from "./server-config-cache";

const legacyDecode = Schema.decodeUnknownEffect(Schema.fromJsonString(StoredServerConfig));
const encodeLegacy = Schema.encodeEffect(StoredServerConfig);

it.effect("keeps canonical provider bytes across replacements, omissions and reordering", () =>
  Effect.gen(function* () {
    const config = cachedConfigFixture(3, 2);
    const [a, b, c] = config.providers;
    const changed = { ...b!, displayName: "Changed", skills: [] };
    const invalid = { ...c!, displayName: "" };
    const sparse = config.providers.slice();
    delete sparse[1];
    const full = Schema.encodeEffect(Schema.fromJsonString(StoredServerConfig));
    for (const providers of [
      config.providers,
      [c!, b!, a!],
      [a!, changed, c!],
      [invalid, a!, b!],
      [c!, b!],
      [],
      config.providers,
    ]) {
      const stored = {
        schemaVersion: 1 as const,
        environmentId: "cache-fixture",
        config: { ...config, providers },
      };
      expect(yield* encodeStoredServerConfig(stored)).toBe(yield* full(stored));
    }
    const incomplete = {
      schemaVersion: 1 as const,
      environmentId: "cache-fixture",
      config: { ...config, providers: sparse },
    };
    expect(yield* Effect.isFailure(full(incomplete))).toBe(true);
    expect(yield* Effect.isFailure(encodeStoredServerConfig(incomplete))).toBe(true);
  }),
);

it.effect("keeps the canonical cache format and restores complete workspace catalogs", () =>
  Effect.gen(function* () {
    const config = cachedConfigFixture(3, 10);
    const provider = config.providers[0]!;
    const stored = {
      schemaVersion: 1 as const,
      environmentId: "cache-fixture",
      config: {
        ...config,
        providers: [
          {
            ...provider,
            workspaceSnapshots: [
              ...provider.workspaceSnapshots!,
              { ...provider.workspaceSnapshots![0]!, cwd: "/different", skills: [] },
              { ...provider.workspaceSnapshots![0]!, cwd: "/pending", slashCommandsPending: true },
              { ...provider.workspaceSnapshots![0]!, cwd: "/no-commands", slashCommands: [] },
            ],
          },
          ...config.providers.slice(1),
        ],
      },
    };
    const raw = yield* encodeStoredServerConfig(stored);
    const legacy = yield* legacyDecode(raw);
    const current = yield* decodeStoredServerConfig(raw);
    expect(current).toEqual(legacy);
    expect(yield* encodeStoredServerConfig(current)).toBe(raw);
    expect(raw).not.toContain("inheritsProviderCatalog");
  }),
);

it.effect(
  "preserves validation and forward-compatible provider filtering for old cache records",
  () =>
    Effect.gen(function* () {
      const config = cachedConfigFixture();
      const provider = config.providers[0]!;
      const encoded = yield* encodeLegacy({
        schemaVersion: 1,
        environmentId: "cache-fixture",
        config,
      });
      const cases = [
        {
          ...provider,
          workspaceSnapshots: [
            { cwd: "/bad", checkedAt: provider.checkedAt, inheritsProviderCatalog: true },
          ],
        },
        { ...provider, skills: [{ name: 123 }], workspaceSnapshots: [] },
        { ...provider, models: [{ id: 123 }] },
        {
          ...provider,
          workspaceSnapshots: [{ ...provider.workspaceSnapshots![0]!, checkedAt: "invalid" }],
        },
        { ...provider, unchangedCatalogs: ["models"], workspaceSnapshots: undefined },
      ];
      for (const invalid of cases) {
        const raw = JSON.stringify({
          schemaVersion: 1,
          environmentId: "cache-fixture",
          config: {
            ...encoded.config,
            providers: [invalid, provider],
          },
        });
        expect(yield* decodeStoredServerConfig(raw)).toEqual(yield* legacyDecode(raw));
      }
      for (const raw of [
        "{",
        "{}",
        JSON.stringify({ schemaVersion: 2, environmentId: "cache-fixture", config }),
      ]) {
        expect((yield* Effect.result(decodeStoredServerConfig(raw)))._tag).toBe("Failure");
      }
    }),
);

it.effect("catalogs stay with their provider when Schema trims a legacy id", () =>
  Effect.gen(function* () {
    const config = cachedConfigFixture(2, 2);
    const encoded = yield* encodeLegacy({ schemaVersion: 1, environmentId: "review", config });
    const [first, second] = encoded.config.providers;
    const raw = JSON.stringify({
      schemaVersion: 1,
      environmentId: "review",
      config: {
        ...encoded.config,
        providers: [first, { ...second, instanceId: ` ${first!.instanceId} `, skills: [] }],
      },
    });
    const canonical = yield* legacyDecode(raw);
    expect(canonical.config.providers.map((provider) => provider.skills.length)).toEqual([30, 0]);
    expect((yield* decodeStoredServerConfig(raw)).config.providers).toEqual(
      canonical.config.providers,
    );
  }),
);

it.effect("a model with every field it can have skips the slow check, a wrong one does not", () =>
  Effect.gen(function* () {
    // `Required` makes a new contract field a type error here until the quick check knows it.
    const effort: Required<SelectProviderOptionDescriptor> = {
      id: "effort",
      label: "Effort",
      description: "How long it thinks",
      type: "select",
      options: [{ id: "high", label: "High", description: "Longer", isDefault: true }],
      currentValue: "high",
      nativeValue: "high",
      effortSource: "personal",
      harnessValue: "medium",
      acpSessionMode: false,
      promptInjectedValues: ["ultra"],
      role: "reasoning",
    };
    const capabilities: Required<ModelCapabilities> = {
      compaction: { kind: "limit", tokens: 180_000 },
      contextWindow: 200_000,
      optionDescriptors: [effort],
      imageInput: true,
      audioInput: false,
    };
    const model: Required<ServerProviderModel> = {
      published: { maker: "Maker", prices: { input: 0, output: 2.5, cachedInput: 0.1 } },
      family: "family",
      aliasFor: "model-1",
      releasedAt: "2026-10-01",
      slug: "model",
      name: "Model",
      shortName: "M",
      subProvider: "Sub",
      aliases: ["m"],
      badge: "new",
      isCustom: false,
      isDefault: true,
      isLegacy: false,
      unavailableReason: "Gone",
      capabilities,
    };
    const withCapability = (part: object) => ({
      ...model,
      capabilities: { ...capabilities, ...part },
    });
    const good = [
      model,
      { ...model, published: { maker: "Maker" } },
      withCapability({ compaction: { kind: "off" } }),
    ];
    const wrong = [
      { ...model, published: { maker: "m".repeat(81) } },
      { ...model, published: { maker: "Maker", prices: { input: -1, output: 1 } } },
      { ...model, published: { maker: "Maker", prices: { input: 1 } } },
      { ...model, published: { maker: "Maker", later: 1 } },
      { ...model, aliasFor: " model-1" },
      { ...model, releasedAt: 5 },
      withCapability({ contextWindow: 0 }),
      withCapability({ contextWindow: 1.5 }),
      withCapability({ audioInput: "yes" }),
      withCapability({ compaction: { kind: "off", tokens: 5 } }),
      withCapability({ compaction: { kind: "limit" } }),
      withCapability({ compaction: { kind: "later", tokens: 5 } }),
      withCapability({ optionDescriptors: [{ ...effort, effortSource: "later" }] }),
      withCapability({ optionDescriptors: [{ ...effort, harnessValue: "" }] }),
    ];
    expect(good.map(isValidModel)).toEqual(good.map(() => true));
    expect(wrong.map(isValidModel)).toEqual(wrong.map(() => false));
    const config = cachedConfigFixture();
    const encoded = yield* encodeLegacy({
      schemaVersion: 1,
      environmentId: "cache-fixture",
      config,
    });
    for (const models of [good, ...wrong.map((entry) => [entry])]) {
      const raw = JSON.stringify({
        ...encoded,
        config: { ...encoded.config, providers: [{ ...encoded.config.providers[0]!, models }] },
      });
      expect(yield* decodeStoredServerConfig(raw)).toEqual(yield* legacyDecode(raw));
    }
  }),
);
