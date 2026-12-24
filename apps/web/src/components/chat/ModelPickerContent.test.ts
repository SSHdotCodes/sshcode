import {
  ANTIGRAVITY_DEFAULT_MODEL,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import { accountRouteStep, providerPlanGroupKey } from "@t3tools/client-runtime/account-routes";
import { groupModelsByMaker, type ModelRouteSource } from "@t3tools/client-runtime/model-makers";
import { describe, expect, it } from "vite-plus/test";

import { deriveProviderInstanceEntries } from "../../providerInstances";
import {
  collectPickerRouteSources,
  foldPickerPlanRef,
  foldPickerSearchItems,
  indexModelFamilies,
  adjacentModelPickerProvider,
  modelPickerEmptyState,
  resolveModelPickerSelectedModel,
  resolvePickerBrowsingRoute,
  shouldIncludeModelPickerOption,
  shouldOfferModelPickerSetup,
} from "./ModelPickerContent";

function entry(status: ServerProvider["status"], driver = "opencode") {
  return deriveProviderInstanceEntries([
    {
      instanceId: ProviderInstanceId.make(`${driver}_work`),
      driver: ProviderDriverKind.make(driver),
      enabled: true,
      installed: true,
      version: null,
      status,
      auth: { status: "authenticated" },
      checkedAt: "2026-08-28T00:00:00.000Z",
      models: [],
      slashCommands: [],
      skills: [],
    },
  ])[0]!;
}

describe("shouldIncludeModelPickerOption", () => {
  it.each(["ready", "error"] as const)(
    "never offers the internal Antigravity default marker as a model when %s",
    (status) => {
      const providerEntry = entry(status, "antigravity");
      expect(
        shouldIncludeModelPickerOption({
          entry: providerEntry,
          option: {
            slug: ANTIGRAVITY_DEFAULT_MODEL,
            name: ANTIGRAVITY_DEFAULT_MODEL,
            isUnavailable: true,
          },
          activeInstanceId: providerEntry.instanceId,
          activeModel: ANTIGRAVITY_DEFAULT_MODEL,
        }),
      ).toBe(false);
    },
  );

  it.each([
    ["opencode", "error"],
    ["opencode", "warning"],
    ["antigravity", "error"],
    ["antigravity", "warning"],
  ] as const)(
    "keeps only the active synthetic %s row when the provider status is %s",
    (driver, status) => {
      const providerEntry = entry(status, driver);
      const activeInstanceId = providerEntry.instanceId;
      const activeModel = "missing-model";

      expect(
        shouldIncludeModelPickerOption({
          entry: providerEntry,
          option: {
            slug: activeModel,
            name: activeModel,
            isUnavailable: true,
          },
          activeInstanceId,
          activeModel,
        }),
      ).toBe(true);
      expect(
        shouldIncludeModelPickerOption({
          entry: providerEntry,
          option: { slug: "stale/model", name: "Stale model" },
          activeInstanceId,
          activeModel,
        }),
      ).toBe(false);
      expect(
        shouldIncludeModelPickerOption({
          entry: providerEntry,
          option: {
            slug: "other/missing",
            name: "Other missing",
            isUnavailable: true,
          },
          activeInstanceId,
          activeModel,
        }),
      ).toBe(false);
      expect(
        shouldIncludeModelPickerOption({
          entry: providerEntry,
          option: { slug: activeModel, name: activeModel, isUnavailable: true },
          activeInstanceId: ProviderInstanceId.make(`${driver}_personal`),
          activeModel,
        }),
      ).toBe(false);
    },
  );
});

describe("resolveModelPickerSelectedModel", () => {
  it("follows the catalog default for the marker but keeps an explicit native model", () => {
    const driverKind = ProviderDriverKind.make("antigravity");
    const previousOptions = [
      { slug: "gemini-fast", name: "Gemini Fast", aliases: [ANTIGRAVITY_DEFAULT_MODEL] },
      { slug: "gemini-pro", name: "Gemini Pro" },
    ];
    const nextOptions = [
      { slug: "gemini-fast", name: "Gemini Fast" },
      { slug: "gemini-pro", name: "Gemini Pro", aliases: [ANTIGRAVITY_DEFAULT_MODEL] },
    ];

    expect(
      resolveModelPickerSelectedModel({
        driverKind,
        model: ANTIGRAVITY_DEFAULT_MODEL,
        options: previousOptions,
      })?.slug,
    ).toBe("gemini-fast");
    expect(
      resolveModelPickerSelectedModel({
        driverKind,
        model: ANTIGRAVITY_DEFAULT_MODEL,
        options: nextOptions,
      })?.slug,
    ).toBe("gemini-pro");
    expect(
      resolveModelPickerSelectedModel({
        driverKind,
        model: "gemini-fast",
        options: nextOptions,
      })?.slug,
    ).toBe("gemini-fast");
  });

  it("does not guess the default from the first model in a catalog", () => {
    expect(
      resolveModelPickerSelectedModel({
        driverKind: ProviderDriverKind.make("antigravity"),
        model: ANTIGRAVITY_DEFAULT_MODEL,
        options: [{ slug: "gemini-fast", name: "Gemini Fast" }],
      }),
    ).toBeUndefined();
  });
});

describe("shouldOfferModelPickerSetup", () => {
  const availableModel = { slug: "gemini-3.1-pro", name: "Gemini 3.1 Pro" };

  it("offers setup before an Antigravity account has models", () => {
    expect(shouldOfferModelPickerSetup(entry("error", "antigravity"), [])).toBe(true);
  });

  it("offers setup after sign-out even if a model remains cached", () => {
    const providerEntry = entry("ready", "antigravity");
    expect(
      shouldOfferModelPickerSetup(
        {
          ...providerEntry,
          snapshot: { ...providerEntry.snapshot, auth: { status: "unauthenticated" } },
        },
        [availableModel],
      ),
    ).toBe(true);
  });

  it("offers setup when the only model is an unavailable saved selection", () => {
    expect(
      shouldOfferModelPickerSetup(entry("ready", "antigravity"), [
        { ...availableModel, isUnavailable: true },
      ]),
    ).toBe(true);
  });

  it("does not offer setup for a ready account with available models", () => {
    expect(shouldOfferModelPickerSetup(entry("ready", "antigravity"), [availableModel])).toBe(
      false,
    );
  });

  it("does not restore a disabled provider while its status snapshot is stale", () => {
    expect(
      shouldOfferModelPickerSetup({ ...entry("error", "antigravity"), enabled: false }, []),
    ).toBe(false);
  });

  it("keeps providers without integrated setup on their existing path", () => {
    expect(shouldOfferModelPickerSetup(entry("error", "codex"), [])).toBe(false);
  });

  it("uses the environment's setup capability for other drivers", () => {
    const providerEntry = entry("error", "custom_driver");
    expect(
      shouldOfferModelPickerSetup(
        {
          ...providerEntry,
          snapshot: {
            ...providerEntry.snapshot,
            setup: { canAuthenticate: true, canInstall: false },
          },
        },
        [],
      ),
    ).toBe(true);
  });
});

describe("adjacentModelPickerProvider", () => {
  const rails = ["favorites", "maker:openai", "maker:anthropic"] as const;

  it("wraps through favorites and makers in rail order", () => {
    expect(adjacentModelPickerProvider({ rails, selected: "maker:openai", direction: 1 })).toBe(
      "maker:anthropic",
    );
    expect(adjacentModelPickerProvider({ rails, selected: "favorites", direction: -1 })).toBe(
      "maker:anthropic",
    );
    expect(adjacentModelPickerProvider({ rails, selected: "maker:anthropic", direction: 1 })).toBe(
      "favorites",
    );
  });

  it("handles an empty rail and a maker that left it", () => {
    expect(
      adjacentModelPickerProvider({ rails: [], selected: "maker:openai", direction: -1 }),
    ).toBe("favorites");
    expect(adjacentModelPickerProvider({ rails, selected: "maker:qwen", direction: 1 })).toBe(
      "favorites",
    );
    expect(adjacentModelPickerProvider({ rails, selected: "maker:qwen", direction: -1 })).toBe(
      "maker:anthropic",
    );
  });
});

describe("model picker empty states", () => {
  it("distinguishes a search miss from a provider with no models", () => {
    expect(modelPickerEmptyState(true, false)).toEqual({
      title: "No matching models",
      description: "Try a shorter name or another provider.",
    });
    expect(modelPickerEmptyState(false, false).description).toContain("Settings › Providers");
  });

  it("explains how to add favorites and treats a search miss separately", () => {
    expect(modelPickerEmptyState(false, true)).toEqual({
      title: "No favorite models",
      description: "Star a model to keep it here.",
    });
    expect(modelPickerEmptyState(true, true).title).toBe("No matching models");
  });
});

describe("model family index", () => {
  it("preserves first-match, missing and duplicate-slug families", () => {
    const models = [
      { slug: "a", family: undefined },
      { slug: "a", family: "later" },
      { slug: "b", family: "b-family" },
    ];
    const index = indexModelFamilies(models);
    for (const slug of ["a", "b", "missing"])
      expect(index.get(slug)).toBe(models.find((model) => model.slug === slug)?.family);
    const catalog = Array.from({ length: 5_000 }, (_, i) => ({
      slug: `model-${i}`,
      family: `family-${i % 8}`,
    }));
    const start = performance.now();
    const before = catalog.map(
      (option) => catalog.find((model) => model.slug === option.slug)?.family,
    );
    const middle = performance.now();
    const families = indexModelFamilies(catalog);
    const after = catalog.map((option) => families.get(option.slug));
    const end = performance.now();
    expect(after).toEqual(before);
    console.info("model families:5000 before/after (ms)", middle - start, end - middle);
  });
});

describe("foldPickerPlanRef", () => {
  const snapNow = Date.parse("2026-12-03T22:44:20.485Z");
  const makeProvider = (
    instanceId: string,
    driver: string,
    displayName: string,
    continuationGroupKey: string,
    models: ReadonlyArray<{ slug: string; name: string }>,
    usageLimits?: ServerProvider["usageLimits"],
  ): ServerProvider => ({
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make(driver),
    displayName,
    continuation: { groupKey: continuationGroupKey },
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-12-03T22:40:34.000Z",
    models: models.map((m) => ({ ...m, isCustom: false, capabilities: null })),
    slashCommands: [],
    skills: [],
    ...(usageLimits ? { usageLimits } : {}),
  });

  const max1 = makeProvider(
    "claudeAgent",
    "claudeAgent",
    "Max 1",
    "claude:home:/synthetic/.claude",
    [{ slug: "claude-opus-5-5", name: "Claude Opus 5.5" }],
    {
      checkedAt: "2026-12-03T22:40:34.000Z",
      windows: [
        {
          id: "seven_day",
          kind: "weekly",
          label: "Weekly",
          usedPercent: 35,
          resetsAt: "2026-12-09T12:00:00.000Z",
          windowDurationMins: 10_080,
        },
      ],
    },
  );
  const max2 = makeProvider(
    "claudeAgent_work",
    "claudeAgent",
    "Max 2",
    "claude:home:/synthetic/.claude",
    [{ slug: "claude-opus-5-5", name: "Claude Opus 5.5" }],
    {
      checkedAt: "2026-12-03T22:40:34.000Z",
      windows: [
        {
          id: "seven_day",
          kind: "weekly",
          label: "Weekly",
          usedPercent: 22,
          resetsAt: "2026-12-10T14:00:00.000Z",
          windowDurationMins: 10_080,
        },
      ],
    },
  );
  const googlePro = makeProvider(
    "antigravity_pro",
    "antigravity",
    "Google Pro",
    "antigravity:instance:antigravity_pro",
    [
      { slug: "gemini-4-neon", name: "Gemini 4 Neon" },
      { slug: "claude-opus-5-5", name: "Claude Opus 5.5" },
    ],
    {
      checkedAt: "2026-12-03T22:28:59.000Z",
      unavailable: { reason: "unsupported" },
      windows: [],
    },
  );
  const googleUltra = makeProvider(
    "antigravity",
    "antigravity",
    "Google Ultra",
    "antigravity:instance:antigravity",
    [
      { slug: "gemini-4-neon", name: "Gemini 4 Neon" },
      { slug: "claude-opus-5-5", name: "Claude Opus 5.5" },
    ],
    {
      checkedAt: "2026-12-03T22:29:10.000Z",
      windows: [
        {
          id: "gemini-weekly",
          kind: "weekly",
          label: "Gemini · Weekly",
          modelIds: ["gemini-4-neon"],
          usedPercent: 24,
          resetsAt: "2026-12-08T06:10:11.000Z",
          windowDurationMins: 10_080,
        },
      ],
    },
  );
  const devin = makeProvider(
    "acpRegistry_devin",
    "acpRegistry",
    "Devin",
    "acpRegistry:instance:acpRegistry_devin",
    [{ slug: "claude-opus-5-5-medium", name: "Claude Opus 5.5" }],
  );

  const buildRouteIndex = (providers: ReadonlyArray<ServerProvider>) => {
    const sources: ModelRouteSource[] = providers.flatMap((p) =>
      p.models.map((m) => ({
        instanceId: p.instanceId,
        driver: p.driver,
        instanceName: p.displayName ?? p.instanceId,
        slug: m.slug,
        name: m.name,
        isLegacy: false,
      })),
    );
    const groups = groupModelsByMaker(sources);
    const index = new Map<
      string,
      {
        model: (typeof groups)[number]["models"][number];
        route: (typeof groups)[number]["models"][number]["routes"][number];
      }
    >();
    for (const group of groups) {
      for (const model of group.models) {
        for (const route of model.routes) {
          for (const source of route.sources) {
            index.set(`${source.instanceId}\u0000${source.slug}`, { model, route });
          }
        }
      }
    }
    return index;
  };

  it("maps near-tie Claude plans and non-continuation Google plans to one row per provider while keeping harnesses separate", () => {
    const providers = [max2, max1, googlePro, googleUltra, devin];
    const routeIndex = buildRouteIndex(providers);
    const resolve = (
      instanceId: string,
      slug: string,
      session: Parameters<typeof foldPickerPlanRef>[0]["session"] = {
        now: snapNow,
        instanceId: null,
        balance: true,
      },
    ) =>
      foldPickerPlanRef({
        ref: { instanceId, slug },
        routeIndex,
        providers,
        session,
        isRunnable: () => true,
      });

    // Near-tie Max 1 and Max 2 both fold to Max 1.
    expect(resolve("claudeAgent", "claude-opus-5-5").instanceId).toBe("claudeAgent");
    expect(resolve("claudeAgent_work", "claude-opus-5-5").instanceId).toBe("claudeAgent");

    // Non-continuation Google Pro and Google Ultra both fold to Google Ultra (even when Pro is listed first).
    expect(resolve("antigravity_pro", "gemini-4-neon").instanceId).toBe("antigravity");
    expect(resolve("antigravity", "gemini-4-neon").instanceId).toBe("antigravity");

    // Opus via Antigravity stays separate from Claude Code and Devin.
    expect(resolve("antigravity_pro", "claude-opus-5-5").instanceId).toBe("antigravity");
    expect(resolve("acpRegistry_devin", "claude-opus-5-5-medium").instanceId).toBe(
      "acpRegistry_devin",
    );

    // Settings/Compare picker (session === null) and balance === false still fold plans cleanly.
    expect(resolve("claudeAgent_work", "claude-opus-5-5", null).instanceId).toBe("claudeAgent");
    expect(resolve("antigravity_pro", "gemini-4-neon", null).instanceId).toBe("antigravity");
    expect(
      resolve("claudeAgent_work", "claude-opus-5-5", {
        now: snapNow,
        instanceId: null,
        balance: false,
      }).instanceId,
    ).toBe("claudeAgent");

    // Running chat or hand pin wins for its provider.
    expect(
      resolve("claudeAgent", "claude-opus-5-5", {
        now: snapNow,
        instanceId: "claudeAgent_work",
        balance: true,
      }).instanceId,
    ).toBe("claudeAgent_work");
    expect(
      resolve("antigravity", "gemini-4-neon", {
        now: snapNow,
        instanceId: "antigravity_pro",
        balance: true,
      }).instanceId,
    ).toBe("antigravity_pro");

    // A pinned plan keeps its row even when temporarily unavailable/unrunnable.
    expect(
      foldPickerPlanRef({
        ref: { instanceId: "claudeAgent", slug: "claude-opus-5-5" },
        routeIndex,
        providers,
        session: {
          now: snapNow,
          instanceId: "claudeAgent_work",
          balance: true,
        },
        isRunnable: (route) => route.source.instanceId !== "claudeAgent_work",
      }).instanceId,
    ).toBe("claudeAgent_work");
  });

  it("names the same plan in browsing as in search/Favorites for an unpinned active model", () => {
    const providers = [max2, max1];
    const groups = groupModelsByMaker(
      providers.flatMap((provider) =>
        provider.models.map((model) => ({
          instanceId: provider.instanceId,
          driver: provider.driver,
          instanceName: provider.displayName ?? provider.instanceId,
          slug: model.slug,
          name: model.name,
          isLegacy: false,
        })),
      ),
    );
    const opusModel = groups.flatMap((group) => group.models)[0]!;
    const unpinnedBrowse = resolvePickerBrowsingRoute({
      model: opusModel,
      activeMakerModel: opusModel,
      activeRef: { instanceId: "claudeAgent_work", slug: "claude-opus-5-5" },
      isAvailable: () => true,
      accountStep: accountRouteStep(providers, { now: snapNow, instanceId: null, balance: true }),
    });
    expect(unpinnedBrowse?.source.instanceId).toBe("claudeAgent");

    // With balancing off and empty memory, unpinned browsing still matches search/Favorites (Max 1).
    const unpinnedBalanceOff = resolvePickerBrowsingRoute({
      model: opusModel,
      activeMakerModel: opusModel,
      activeRef: { instanceId: "claudeAgent_work", slug: "claude-opus-5-5" },
      isAvailable: () => true,
      accountStep: accountRouteStep(providers, { now: snapNow, instanceId: null, balance: false }),
    });
    expect(unpinnedBalanceOff?.source.instanceId).toBe("claudeAgent");

    // With balancing off and route memory naming Max 2, browsing honors memory like search/Favorites.
    const rememberedBalanceOff = resolvePickerBrowsingRoute({
      model: opusModel,
      activeMakerModel: opusModel,
      activeRef: { instanceId: "claudeAgent_work", slug: "claude-opus-5-5" },
      lastUsed: { instanceId: "claudeAgent_work", slug: "claude-opus-5-5" },
      isAvailable: () => true,
      accountStep: accountRouteStep(providers, { now: snapNow, instanceId: null, balance: false }),
    });
    expect(rememberedBalanceOff?.source.instanceId).toBe("claudeAgent_work");

    const pinnedBrowse = resolvePickerBrowsingRoute({
      model: opusModel,
      activeMakerModel: opusModel,
      activeRef: { instanceId: "claudeAgent_work", slug: "claude-opus-5-5" },
      isAvailable: () => true,
      accountStep: accountRouteStep(providers, {
        now: snapNow,
        instanceId: "claudeAgent_work",
        balance: true,
      }),
    });
    expect(pinnedBrowse?.source.instanceId).toBe("claudeAgent_work");
  });

  it("does not show a starred effort alias next to the folded row in Mac search", () => {
    const max1WithAlias = makeProvider(
      "claudeAgent",
      "claudeAgent",
      "Max 1",
      "claude:home:/synthetic/.claude",
      [
        { slug: "claude-opus-5-5", name: "Claude Opus 5.5" },
        { slug: "claude-opus-5-5-max", name: "Claude Opus 5.5 Max" },
      ],
      max1.usageLimits,
    );
    const max2WithAlias = makeProvider(
      "claudeAgent_work",
      "claudeAgent",
      "Max 2",
      "claude:home:/synthetic/.claude",
      [
        { slug: "claude-opus-5-5", name: "Claude Opus 5.5" },
        { slug: "claude-opus-5-5-max", name: "Claude Opus 5.5 Max" },
      ],
      max2.usageLimits,
    );
    const providers = [max1WithAlias, max2WithAlias];
    const groups = groupModelsByMaker(
      providers.flatMap((provider) =>
        provider.models.map((model) => ({
          instanceId: provider.instanceId,
          driver: provider.driver,
          instanceName: provider.displayName ?? provider.instanceId,
          slug: model.slug,
          name: model.name,
          isLegacy: false,
        })),
      ),
    );
    const routeIndex = new Map<
      string,
      {
        model: (typeof groups)[number]["models"][number];
        route: (typeof groups)[number]["models"][number]["routes"][number];
        planGroupKey: string;
      }
    >();
    for (const group of groups) {
      for (const model of group.models) {
        for (const route of model.routes) {
          const planGroupKey = `${model.key}\u0000${providerPlanGroupKey(route)}`;
          for (const source of route.sources) {
            routeIndex.set(`${source.instanceId}\u0000${source.slug}`, {
              model,
              route,
              planGroupKey,
            });
          }
        }
      }
    }
    const items = [
      { instanceId: "claudeAgent", slug: "claude-opus-5-5-max" },
      { instanceId: "claudeAgent", slug: "claude-opus-5-5" },
      { instanceId: "claudeAgent_work", slug: "claude-opus-5-5" },
    ];
    const folded = foldPickerSearchItems({
      items,
      routeIndex,
      accountRef: (ref) =>
        foldPickerPlanRef({
          ref,
          routeIndex,
          providers,
          session: { now: snapNow, instanceId: null, balance: true },
          isRunnable: () => true,
        }),
    });
    expect(folded).toEqual([{ instanceId: "claudeAgent", slug: "claude-opus-5-5" }]);

    // With only ONE plan, a starred effort alias (Opus 5.5 Max) stays in search results.
    const singleGroups = groupModelsByMaker(
      max1WithAlias.models.map((model) => ({
        instanceId: max1WithAlias.instanceId,
        driver: max1WithAlias.driver,
        instanceName: max1WithAlias.displayName ?? max1WithAlias.instanceId,
        slug: model.slug,
        name: model.name,
        isLegacy: false,
      })),
    );
    const singleIndex = new Map<
      string,
      {
        model: (typeof singleGroups)[number]["models"][number];
        route: (typeof singleGroups)[number]["models"][number]["routes"][number];
        planGroupKey: string;
      }
    >();
    for (const group of singleGroups) {
      for (const model of group.models) {
        for (const route of model.routes) {
          const planGroupKey = `${model.key}\u0000${providerPlanGroupKey(route)}`;
          for (const source of route.sources) {
            singleIndex.set(`${source.instanceId}\u0000${source.slug}`, {
              model,
              route,
              planGroupKey,
            });
          }
        }
      }
    }
    const singleItems = [
      { instanceId: "claudeAgent", slug: "claude-opus-5-5" },
      { instanceId: "claudeAgent", slug: "claude-opus-5-5-max" },
    ];
    expect(
      foldPickerSearchItems({
        items: singleItems,
        routeIndex: singleIndex,
        accountRef: (ref) => ref,
      }),
    ).toEqual(singleItems);
  });

  it("keeps each plan’s own compaction control when collecting the same model", () => {
    const slug = "claude-opus-5-5";
    const plans = [max1, max2].map((plan, i) => ({
      ...plan,
      models: [
        {
          slug,
          name: "Opus",
          isCustom: false,
          capabilities: {
            contextWindow: 1000000,
            compaction: { kind: "window" as const, tokens: i ? 350000 : 512000 },
          },
        },
      ],
    }));
    const sources = collectPickerRouteSources({
      instanceEntries: deriveProviderInstanceEntries(plans),
      modelOptionsByInstance: new Map(plans.map((p) => [p.instanceId, p.models])),
      activeInstanceId: max1.instanceId,
      activeModel: slug,
      keptInstanceId: null,
      matchesLockedProvider: () => true,
    });
    expect(sources.map((s) => [s.instanceId, s.compaction])).toEqual([
      [max1.instanceId, { kind: "window", tokens: 512000 }],
      [max2.instanceId, { kind: "window", tokens: 350000 }],
    ]);
  });

  it("keeps a disabled pinned plan in picker sources so folding preserves it instead of falling through", () => {
    const disabledMax2: ServerProvider = {
      ...max2,
      enabled: false,
      status: "disabled",
    };
    const entries = deriveProviderInstanceEntries([max1, disabledMax2]);
    const sources = collectPickerRouteSources({
      instanceEntries: entries,
      modelOptionsByInstance: new Map([
        [max1.instanceId, [{ slug: "claude-opus-5-5", name: "Claude Opus 5.5" }]],
        // Disabled instance may even have no options in modelOptionsByInstance.
        [disabledMax2.instanceId, []],
      ]),
      activeInstanceId: disabledMax2.instanceId,
      activeModel: "claude-opus-5-5",
      keptInstanceId: disabledMax2.instanceId,
      matchesLockedProvider: () => true,
    });

    const keptSource = sources.find((source) => source.instanceId === disabledMax2.instanceId);
    expect(keptSource).toBeDefined();
    expect(keptSource?.unavailableReason).not.toBeNull();

    const groups = groupModelsByMaker(sources);
    const index = new Map<
      string,
      {
        model: (typeof groups)[number]["models"][number];
        route: (typeof groups)[number]["models"][number]["routes"][number];
      }
    >();
    for (const group of groups) {
      for (const model of group.models) {
        for (const route of model.routes) {
          for (const source of route.sources) {
            index.set(`${source.instanceId}\u0000${source.slug}`, { model, route });
          }
        }
      }
    }
    const folded = foldPickerPlanRef({
      ref: { instanceId: max1.instanceId, slug: "claude-opus-5-5" },
      routeIndex: index,
      providers: [max1, disabledMax2],
      session: { now: snapNow, instanceId: disabledMax2.instanceId, balance: true },
      isRunnable: (route) => route.source.unavailableReason === null,
    });
    expect(folded.instanceId).toBe(disabledMax2.instanceId);
  });

  it("shows Qwen Code · Local with Qwen's registry icon in web picker route sources", () => {
    const qwenIcon = "https://cdn.agentclientprotocol.com/registry/v1/latest/qwen-code.svg";
    const localQwen: ServerProvider = {
      instanceId: ProviderInstanceId.make("local_qwen"),
      driver: ProviderDriverKind.make("acpRegistry"),
      displayName: "Local · Qwen Code",
      iconUrl: qwenIcon,
      enabled: true,
      installed: true,
      version: "0.30.6",
      status: "ready",
      auth: { status: "unknown" },
      checkedAt: "2026-12-19T00:00:00.000Z",
      models: [
        {
          slug: "local-qwen-qwen4-35b-a3b-w4a8",
          name: "Qwen4 35B",
          aliasFor: "qwen4-35b-a3b",
          isCustom: false,
          capabilities: null,
        },
      ],
      slashCommands: [],
      skills: [],
    };
    const entries = deriveProviderInstanceEntries([localQwen]);
    const sources = collectPickerRouteSources({
      instanceEntries: entries,
      modelOptionsByInstance: new Map([
        [localQwen.instanceId, [{ slug: "local-qwen-qwen4-35b-a3b-w4a8", name: "Qwen4 35B" }]],
      ]),
      activeInstanceId: localQwen.instanceId,
      activeModel: "local-qwen-qwen4-35b-a3b-w4a8",
      keptInstanceId: null,
      matchesLockedProvider: () => true,
    });
    const groups = groupModelsByMaker(sources);
    const qwen = groups.find((group) => group.maker.id === "qwen");
    expect(qwen?.maker.icon).toEqual({ driver: "acpRegistry", acpAgentId: "qwen-code" });
    const route = qwen?.models[0]?.routes[0];
    expect(route?.label).toBe("Local · Qwen Code");
    expect(route?.source.entry.acpRegistryIconUrl).toBe(qwenIcon);
  });

  it("prefers Claude Code over remembered Google Ultra, falls back when all Claude accounts are tight/out, and keeps explicit Google Ultra pins", () => {
    const sonnet = "claude-sonnet-5-5";
    const claudeUsage = (usedPercent: number, limited = false): ServerProvider["usageLimits"] => ({
      checkedAt: "2026-12-03T22:40:34.000Z",
      windows: [
        {
          id: "seven_day",
          kind: "weekly",
          label: "Weekly",
          usedPercent,
          ...(limited ? { limited: true } : {}),
          resetsAt: "2026-12-09T12:00:00.000Z",
          windowDurationMins: 10_080,
        },
      ],
    });
    const sonnetMax1 = makeProvider(
      "claudeAgent",
      "claudeAgent",
      "Max 1",
      "claude:home:/synthetic/.claude",
      [{ slug: sonnet, name: "Claude Sonnet 5.5" }],
      claudeUsage(76), // 24% left (open)
    );
    const sonnetMax2Unknown = makeProvider(
      "claudeAgent_work",
      "claudeAgent",
      "Max 2",
      "claude:home:/synthetic/.claude",
      [{ slug: sonnet, name: "Claude Sonnet 5.5" }],
    );
    const sonnetGoogleUltra = makeProvider(
      "antigravity",
      "antigravity",
      "Google Ultra",
      "antigravity:instance:antigravity",
      [{ slug: sonnet, name: "Claude Sonnet 5.5" }],
      {
        checkedAt: "2026-12-03T22:29:10.000Z",
        windows: [
          {
            id: "3p-weekly",
            kind: "weekly",
            label: "Claude & GPT (shared) · Weekly",
            modelIds: [sonnet],
            usedPercent: 15,
            resetsAt: "2026-12-08T06:10:11.000Z",
            windowDurationMins: 10_080,
          },
        ],
      },
    );
    const buildModel = (list: ReadonlyArray<ServerProvider>) =>
      groupModelsByMaker(
        list.flatMap((provider) =>
          provider.models.map((model) => ({
            instanceId: provider.instanceId,
            driver: provider.driver,
            instanceName: provider.displayName ?? provider.instanceId,
            slug: model.slug,
            name: model.name,
            isLegacy: false,
          })),
        ),
      )[0]!.models[0]!;

    const rememberedGoogle = {
      instanceId: "antigravity",
      slug: sonnet,
      over: { instanceId: "claudeAgent", slug: sonnet },
    };

    // 1. Remembered Google Ultra, Max 1 open (24%), Max 2 unknown -> Claude Code wins.
    const normalProviders = [sonnetMax1, sonnetMax2Unknown, sonnetGoogleUltra];
    const normalModel = buildModel(normalProviders);
    expect(
      resolvePickerBrowsingRoute({
        model: normalModel,
        activeMakerModel: null,
        activeRef: { instanceId: "codex", slug: "gpt-6.2-sol" },
        lastUsed: rememberedGoogle,
        isAvailable: () => true,
        accountStep: accountRouteStep(normalProviders, {
          now: snapNow,
          instanceId: null,
          balance: true,
        }),
      })?.source.instanceId,
    ).toBe("claudeAgent");

    // 2. Both Claude accounts tight/out, Google Ultra open -> Google Ultra wins.
    const exhaustedProviders = [
      { ...sonnetMax1, usageLimits: claudeUsage(97) },
      { ...sonnetMax2Unknown, usageLimits: claudeUsage(100, true) },
      sonnetGoogleUltra,
    ];
    const exhaustedModel = buildModel(exhaustedProviders);
    expect(
      resolvePickerBrowsingRoute({
        model: exhaustedModel,
        activeMakerModel: null,
        activeRef: { instanceId: "codex", slug: "gpt-6.2-sol" },
        isAvailable: () => true,
        accountStep: accountRouteStep(exhaustedProviders, {
          now: snapNow,
          instanceId: null,
          balance: true,
        }),
      })?.source.instanceId,
    ).toBe("antigravity");

    // 3. One Claude account out, the other open -> Claude Code on the open one.
    const oneOpenProviders = [
      { ...sonnetMax1, usageLimits: claudeUsage(100, true) },
      { ...sonnetMax2Unknown, usageLimits: claudeUsage(25) },
      sonnetGoogleUltra,
    ];
    expect(
      resolvePickerBrowsingRoute({
        model: buildModel(oneOpenProviders),
        activeMakerModel: null,
        activeRef: { instanceId: "codex", slug: "gpt-6.2-sol" },
        lastUsed: rememberedGoogle,
        isAvailable: () => true,
        accountStep: accountRouteStep(oneOpenProviders, {
          now: snapNow,
          instanceId: null,
          balance: true,
        }),
      })?.source.instanceId,
    ).toBe("claudeAgent_work");

    // 4. Explicit pin on Google Ultra stays.
    expect(
      resolvePickerBrowsingRoute({
        model: normalModel,
        activeMakerModel: normalModel,
        activeRef: { instanceId: "antigravity", slug: sonnet },
        lastUsed: rememberedGoogle,
        isAvailable: () => true,
        accountStep: accountRouteStep(normalProviders, {
          now: snapNow,
          instanceId: "antigravity",
          balance: true,
        }),
      })?.source.instanceId,
    ).toBe("antigravity");
  });
});
