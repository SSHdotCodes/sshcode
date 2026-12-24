import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerConfig,
  type ServerProvider,
} from "@t3tools/contracts";
import { accountRouteStep, routeStanding } from "@t3tools/client-runtime/account-routes";
import { groupModelsByMaker } from "@t3tools/client-runtime/model-makers";
import Storage from "expo-sqlite/kv-store";
import { describe, expect, it, vi } from "vite-plus/test";

import { buildModelOptions, type ModelOption } from "../../lib/modelOptions";
import {
  buildModelOptionMakerCatalog,
  makerModelRoute,
  modelOptionRoute,
  orderMakerGroupsByUse,
  readModelRouteMemory,
  routeOptions,
  routeRowOption,
  routeAccountDetails,
  saveModelRoute,
} from "./modelMakerCatalog";

vi.mock("expo-sqlite/kv-store", () => ({
  default: { getItemSync: vi.fn(() => null), setItemSync: vi.fn() },
}));

const model = "claude-opus-5-5";
const provider = (instanceId: string, driver: string, slug: string): ServerProvider => ({
  instanceId: ProviderInstanceId.make(instanceId),
  driver: ProviderDriverKind.make(driver),
  displayName: driver,
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-11-07T00:00:00.000Z",
  models: [{ slug, name: "Claude Opus 5.5", isCustom: false, capabilities: null }],
  slashCommands: [],
  skills: [],
});

describe("mobile account routes", () => {
  const now = Date.parse("2026-11-17T08:00:00.000Z");
  const account = (instanceId: string, usedPercent: number): ServerProvider => ({
    ...provider(instanceId, "claudeAgent", model),
    continuation: { groupKey: "claude:home:/synthetic/.claude" },
    usageLimits: {
      checkedAt: "2026-11-17T08:00:00.000Z",
      windows: [
        {
          id: "seven_day",
          kind: "weekly",
          label: "Weekly",
          usedPercent,
          resetsAt: "2026-11-19T08:00:00.000Z",
          windowDurationMins: 10_080,
        },
      ],
    },
  });
  const first = account("claudeAgent", 90);
  const second = account("claudeAgent_work", 10);
  const providers = [first, second];
  const all = options(providers);
  const makerModel = buildModelOptionMakerCatalog(all, { providers }).groups[0]!.models[0]!;

  it("keeps the window reset beside an active health notice", () => {
    const option = {
      ...all[0]!,
      providerRecentFailure: {
        kind: "usage_limit" as const,
        message: "Family limit reached",
        occurredAt: "2026-11-17T08:00:00.000Z",
        resetAt: "2026-11-17T09:00:00.000Z",
      },
    };
    const standing = routeStanding(providers, first.instanceId, model, now);
    expect(routeAccountDetails(option, standing, now)).toEqual({
      description: expect.stringContaining("At its usage limit"),
      trailingText: "10% left · resets Thu",
    });
    expect(routeAccountDetails(all[0]!, standing, now)).toEqual({
      description: "10% left · resets Thu",
      trailingText: null,
    });
  });

  it("keeps the two Runs in rows and the balanced favorite on their own accounts, without compaction", () => {
    const plans: ReadonlyArray<ServerProvider> = providers.map((provider, index) => ({
      ...provider,
      models: provider.models.map((row) => ({
        ...row,
        capabilities: { compaction: { kind: "window" as const, tokens: index ? 350000 : 512000 } },
      })),
    }));
    const rows = buildModelOptions({ providers: plans } as ServerConfig, null, undefined, null);
    const grouped = buildModelOptionMakerCatalog(rows, {
      providers: plans,
      favorites: [{ instanceId: first.instanceId, slug: model }],
    }).groups[0]!.models[0]!;
    const routes = grouped.routes.map((route) => routeRowOption(grouped, route, 0, rows[0]!));
    expect(routes.map((row) => row.selection.instanceId)).toEqual([
      first.instanceId,
      second.instanceId,
    ]);
    expect(routes.map((row) => row.subtitle).join(" ")).not.toContain("compact");
    const preferred = makerModelRoute(grouped, null, {}, accountRouteStep(plans, { now }))!;
    const balanced = routeRowOption(grouped, preferred, 1);
    expect(balanced.selection.instanceId).toBe(second.instanceId);
    expect(balanced.subtitle).not.toContain("compact");
  });

  it("starts on the roomier account only when balancing is enabled", () => {
    expect(
      makerModelRoute(makerModel, null, {}, accountRouteStep(providers, { now }))?.source
        .instanceId,
    ).toBe(second.instanceId);
    expect(makerModelRoute(makerModel, null, {})?.source.instanceId).toBe(first.instanceId);
  });

  it("keeps a running chat's account even when memory names the other account", () => {
    const rememberedSecond = { [makerModel.key]: { instanceId: second.instanceId, slug: model } };
    expect(
      makerModelRoute(
        makerModel,
        null,
        rememberedSecond,
        accountRouteStep(providers, { now, instanceId: first.instanceId }),
      )?.source.instanceId,
    ).toBe(first.instanceId);
    expect(
      makerModelRoute(
        makerModel,
        null,
        {},
        accountRouteStep(providers, { now, instanceId: second.instanceId }),
      )?.source.instanceId,
    ).toBe(second.instanceId);
  });

  it("uses the same plan chooser for the displayed model: balancer when unpinned, kept plan when pinned or running", () => {
    // Unpinned draft seeded on the busier plan follows the balancer (matching Search & Favorites).
    expect(
      makerModelRoute(makerModel, all[0]!, {}, accountRouteStep(providers, { now }))?.source.option,
    ).toBe(all[1]);
    // Pinned / running chat keeps its named plan.
    expect(
      makerModelRoute(
        makerModel,
        all[0]!,
        {},
        accountRouteStep(providers, { now, instanceId: first.instanceId }),
      )?.source.option,
    ).toBe(all[0]);
    expect(
      makerModelRoute(
        makerModel,
        all[1]!,
        {},
        accountRouteStep(providers, { now, instanceId: second.instanceId }),
      )?.source.option,
    ).toBe(all[1]);
  });

  it.each(["isHidden", "isUnavailable"] as const)(
    "passes over a roomier account whose model is %s",
    (flag) => {
      const restricted = all.map((option) =>
        option.selection.instanceId === second.instanceId ? { ...option, [flag]: true } : option,
      );
      const model = buildModelOptionMakerCatalog(restricted, { providers }).groups[0]!.models[0]!;
      expect(
        makerModelRoute(model, null, {}, accountRouteStep(providers, { now }))?.source.instanceId,
      ).toBe(first.instanceId);
    },
  );

  it("forgets account preferences while balancing, and remembers other route choices", () => {
    const secondRef = { instanceId: second.instanceId, slug: model };
    saveModelRoute(makerModel, secondRef, providers, false);
    expect(readModelRouteMemory()[makerModel.key]).toMatchObject(secondRef);
    expect(makerModelRoute(makerModel, null, readModelRouteMemory())?.source.instanceId).toBe(
      second.instanceId,
    );

    saveModelRoute(makerModel, secondRef, providers, true);
    expect(readModelRouteMemory()[makerModel.key]).toBeUndefined();
    expect(Storage.setItemSync).toHaveBeenLastCalledWith(expect.any(String), "{}");

    const gateway = provider("opencode", "opencode", model);
    const withGateway = [...providers, gateway];
    const routesModel = groupModelsByMaker(options(withGateway).map(modelOptionRoute))[0]!
      .models[0]!;
    const gatewayRef = { instanceId: gateway.instanceId, slug: model };
    saveModelRoute(routesModel, gatewayRef, withGateway, true);
    expect(readModelRouteMemory()[routesModel.key]).toMatchObject(gatewayRef);
  });
});

function options(providers: ReadonlyArray<ServerProvider>): ModelOption[] {
  return providers.flatMap((provider) =>
    provider.models.map((entry) => ({
      key: `${provider.instanceId}:${entry.slug}`,
      providerKey: provider.instanceId,
      providerDriver: provider.driver,
      providerLabel: provider.driver,
      label: entry.name,
      subtitle: "",
      isLegacy: entry.isLegacy === true,
      isDefault: false,
      capabilities: null,
      selection: { instanceId: provider.instanceId, model: entry.slug },
    })),
  );
}

describe("mobile maker catalog", () => {
  it("starts GLM on Mistral Vibe when that plan offers the model", () => {
    const glm = (instanceId: string, driver: string, slug: string, displayName: string) => ({
      ...provider(instanceId, driver, slug),
      displayName,
      models: [{ slug, name: "GLM-5.3 Flash", isCustom: false, capabilities: null }],
    });
    const pi = glm("pi", "pi", "openrouter/z-ai/glm-5.3-flash", "Pi");
    const vibe = glm("mistral-vibe", "acpRegistry", "zai-glm-5-3-flash", "Mistral Vibe");
    const pick = (providers: readonly ServerProvider[]) => {
      const catalog = buildModelOptionMakerCatalog(
        buildModelOptions({ providers } as ServerConfig, null, undefined, null),
        { providers },
      );
      const model = catalog.groups
        .flatMap(({ models }) => models)
        .find(({ name }) => name === "GLM-5.3 Flash");
      return makerModelRoute(model!, null, {})?.source.instanceId;
    };
    expect(pick([pi, vibe])).toBe(vibe.instanceId);
    expect(pick([pi])).toBe(pi.instanceId);
  });

  it("lists the makers used most lately first, like the web rail", () => {
    const providers = [
      provider("codex", "codex", "gpt-6.1-sol"),
      provider("claudeAgent", "claudeAgent", model),
    ];
    const all = options(providers);
    const catalog = buildModelOptionMakerCatalog(all, { providers });
    const now = Date.parse("2026-11-13T07:00:00.000Z");
    const ordered = orderMakerGroupsByUse(
      catalog.groups,
      [
        { instanceId: "claudeAgent", slug: model, at: now - 86_400_000 },
        { instanceId: "claudeAgent", slug: model, at: now - 2 * 86_400_000 },
        { instanceId: "codex", slug: "gpt-6.1-sol", at: now - 86_400_000 },
      ],
      all.map(modelOptionRoute),
      now,
    );
    expect(ordered.map((group) => group.maker.id)).toEqual(["anthropic", "openai"]);
    expect(catalog.groups.map((group) => group.maker.id)).toEqual(["openai", "anthropic"]);
  });

  it("orders models within each maker by recent chat starts", () => {
    const claude = {
      ...provider("claudeAgent", "claudeAgent", "claude-sonnet-5-5"),
      models: [
        {
          slug: "claude-sonnet-5-5",
          name: "Claude Sonnet 5.5",
          isCustom: false,
          capabilities: null,
        },
        {
          slug: "claude-opus-5-5",
          name: "Claude Opus 5.5",
          isCustom: false,
          capabilities: null,
        },
      ],
    };
    const all = options([claude]);
    const catalog = buildModelOptionMakerCatalog(all, { providers: [claude] });
    const now = Date.parse("2026-11-13T07:00:00.000Z");
    const ordered = orderMakerGroupsByUse(
      catalog.groups,
      [{ instanceId: "claudeAgent", slug: "claude-opus-5-5", at: now - 86_400_000 }],
      all.map(modelOptionRoute),
      now,
    );
    expect(ordered[0]!.models.map((entry) => entry.name)).toEqual([
      "Claude Opus 5.5",
      "Claude Sonnet 5.5",
    ]);
  });

  it("keeps compaction out of route labels in favorites and search", () => {
    const p = provider("codex", "codex", "gpt-6.3-astra");
    const providers: ReadonlyArray<ServerProvider> = [
      {
        ...p,
        models: [
          {
            ...p.models[0]!,
            name: "GPT-6.3 Astra",
            capabilities: {
              contextWindow: 272000,
              compaction: { kind: "estimate" as const, tokens: 450000 },
            },
          },
        ],
      },
    ];
    for (const search of ["", "astra"]) {
      const catalog = buildModelOptionMakerCatalog(
        buildModelOptions({ providers } as ServerConfig, null, undefined, null),
        { providers, search, favorites: [{ instanceId: p.instanceId, slug: "gpt-6.3-astra" }] },
      );
      const row = catalog.groups[0]!.models[0]!;
      const subtitle = routeRowOption(row, row.routes[0]!).subtitle ?? "";
      expect(subtitle).not.toContain("compact");
      expect(subtitle).not.toContain("450k");
    }
  });

  it("uses the shared native routing policy for rows and remapped favorites", () => {
    const providers = [
      provider("claudeAgent", "claudeAgent", model),
      provider("opencode", "opencode", `anthropic/${model}`),
    ];
    const catalog = buildModelOptionMakerCatalog(options(providers), { providers });
    const makerModel = catalog.groups[0]!.models[0]!;
    expect(makerModel.routes).toHaveLength(1);
    const row = routeRowOption(makerModel, makerModel.routes[0]!, makerModel.routes.length - 1);
    expect(row.selection).toEqual({ instanceId: "claudeAgent", model });
    expect(row.subtitle).toBe("claudeAgent");
    expect(catalog.resolveFavorite({ instanceId: "opencode", slug: `anthropic/${model}` })).toEqual(
      { instanceId: "claudeAgent", slug: model },
    );
  });

  it("keeps a selected legacy phone option while hiding the rest", () => {
    const native = provider("claudeAgent", "claudeAgent", model);
    const providers = [
      {
        ...native,
        models: [
          ...native.models,
          { ...native.models[0]!, slug: "claude-opus-5", name: "Claude Opus 5", isLegacy: true },
          {
            ...native.models[0]!,
            slug: "claude-opus-4-8",
            name: "Claude Opus 4.8",
            isLegacy: true,
          },
        ],
      },
    ];
    const selected = { instanceId: "claudeAgent", slug: "claude-opus-5" };
    const catalog = buildModelOptionMakerCatalog(options(providers), {
      providers,
      selected: [selected],
    });
    expect(catalog.sources.map((source) => source.option.selection.model)).toEqual([
      model,
      selected.slug,
    ]);
  });
  it("includes sibling effort-suffixed options in routeOptions and matches them in makerModelRoute", () => {
    const work: ServerProvider = {
      ...provider("opencode_work", "opencode", "blackwell-glm/glm-5.3-flash"),
      models: [
        {
          slug: "blackwell-glm/glm-5.3-flash",
          name: "GLM-5.3 Flash",
          isCustom: false,
          capabilities: null,
        },
        {
          slug: "blackwell-glm/glm-5.3-flash-max",
          name: "GLM-5.3 Flash Max",
          isCustom: false,
          capabilities: null,
        },
      ],
    };
    const other: ServerProvider = {
      ...provider("opencode", "opencode", "zai/glm-5.3-flash"),
      models: [
        { slug: "zai/glm-5.3-flash", name: "GLM-5.3 Flash", isCustom: false, capabilities: null },
      ],
    };
    const all = options([other, work]);
    const catalog = buildModelOptionMakerCatalog(all, {
      providers: [other, work],
      search: "glm-5.3-flash",
    });
    const makerModel = catalog.groups
      .flatMap((group) => group.models)
      .find((entry) => entry.routes.some((route) => route.sources.length > 1));
    expect(makerModel).toBeDefined();
    // With opencode remembered as last-used, defaultModelRoute picks opencode; matching
    // opencode_work proves makerModelRoute inspected route.sources for the effort-suffixed option.
    const memory = { [makerModel!.key]: { instanceId: "opencode", slug: "zai/glm-5.3-flash" } };
    expect(makerModelRoute(makerModel!, null, memory)?.source.instanceId).toBe("opencode");
    const maxOption = all.find(
      (option) => option.selection.model === "blackwell-glm/glm-5.3-flash-max",
    )!;
    expect(routeOptions(makerModel!).map((option) => option.key)).toContain(maxOption.key);
    expect(
      makerModelRoute(makerModel!, maxOption, memory)?.sources.map((s) => s.option.key),
    ).toContain(maxOption.key);
    expect(makerModelRoute(makerModel!, maxOption, memory)?.source.instanceId).toBe(
      "opencode_work",
    );
  });

  it("prefers Claude Code over remembered Google Plan on mobile, falls back when all Claude accounts are tight/out, and keeps explicit pins", () => {
    const now = Date.parse("2026-11-17T08:00:00.000Z");
    const sonnet = "claude-sonnet-5-5";
    const claudeUsage = (usedPercent: number, limited = false): ServerProvider["usageLimits"] => ({
      checkedAt: "2026-11-17T08:00:00.000Z",
      windows: [
        {
          id: "seven_day",
          kind: "weekly",
          label: "Weekly",
          usedPercent,
          ...(limited ? { limited: true } : {}),
          resetsAt: "2026-11-19T08:00:00.000Z",
          windowDurationMins: 10_080,
        },
      ],
    });
    const makeClaude = (
      instanceId: string,
      usageLimits?: ServerProvider["usageLimits"],
    ): ServerProvider => ({
      ...provider(instanceId, "claudeAgent", sonnet),
      continuation: { groupKey: "claude:home:/synthetic/.claude" },
      models: [{ slug: sonnet, name: "Claude Sonnet 5.5", isCustom: false, capabilities: null }],
      ...(usageLimits ? { usageLimits } : {}),
    });
    const googlePlan: ServerProvider = {
      ...provider("antigravity", "antigravity", sonnet),
      displayName: "Google Plan",
      continuation: { groupKey: "antigravity:instance:antigravity" },
      auth: { status: "authenticated", type: "oauth-personal", label: "Google AI Plan" },
      models: [{ slug: sonnet, name: "Claude Sonnet 5.5", isCustom: false, capabilities: null }],
      usageLimits: {
        checkedAt: "2026-11-17T08:00:00.000Z",
        windows: [
          {
            id: "3p-weekly",
            kind: "weekly",
            label: "Claude & GPT (shared) · Weekly",
            modelIds: [sonnet],
            usedPercent: 10,
            resetsAt: "2026-11-22T08:00:00.000Z",
            windowDurationMins: 10_080,
          },
        ],
      },
    };
    const build = (list: ReadonlyArray<ServerProvider>) => {
      const allOpts = options(list);
      const catalog = buildModelOptionMakerCatalog(allOpts, { providers: list });
      return { allOpts, model: catalog.groups[0]!.models[0]! };
    };

    const primaryOpen = makeClaude("claudeAgent", claudeUsage(76));
    const workUnknown = makeClaude("claudeAgent_work");
    const normalProviders = [primaryOpen, workUnknown, googlePlan];
    const normal = build(normalProviders);
    const memory = {
      [normal.model.key]: {
        instanceId: "antigravity",
        slug: sonnet,
        over: { instanceId: "claudeAgent", slug: sonnet },
      },
    };

    // Remembered Google Plan does not override Claude Code.
    expect(
      makerModelRoute(
        normal.model,
        null,
        memory,
        accountRouteStep(normalProviders, { now, instanceId: null, balance: true }),
      )?.source.instanceId,
    ).toBe("claudeAgent");

    // Both Claude accounts tight/out -> Google Plan.
    const exhaustedProviders = [
      makeClaude("claudeAgent", claudeUsage(97)),
      makeClaude("claudeAgent_work", claudeUsage(100, true)),
      googlePlan,
    ];
    const exhausted = build(exhaustedProviders);
    expect(
      makerModelRoute(
        exhausted.model,
        null,
        {},
        accountRouteStep(exhaustedProviders, { now, instanceId: null, balance: true }),
      )?.source.instanceId,
    ).toBe("antigravity");

    // One Claude account out, the other open -> Claude Code on the open one.
    const oneOpenProviders = [
      makeClaude("claudeAgent", claudeUsage(100, true)),
      makeClaude("claudeAgent_work", claudeUsage(20)),
      googlePlan,
    ];
    const oneOpen = build(oneOpenProviders);
    expect(
      makerModelRoute(
        oneOpen.model,
        null,
        memory,
        accountRouteStep(oneOpenProviders, { now, instanceId: null, balance: true }),
      )?.source.instanceId,
    ).toBe("claudeAgent_work");

    // Explicit pin on Google Plan stays.
    const googleOption = normal.allOpts.find((o) => o.selection.instanceId === "antigravity")!;
    expect(
      makerModelRoute(
        normal.model,
        googleOption,
        memory,
        accountRouteStep(normalProviders, { now, instanceId: "antigravity", balance: true }),
      )?.source.instanceId,
    ).toBe("antigravity");
  });
});
