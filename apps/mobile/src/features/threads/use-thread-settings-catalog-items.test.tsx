// @vitest-environment jsdom
import { act, useLayoutEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerConfig,
  type ServerProvider,
} from "@t3tools/contracts";
import { favoriteModelOptions } from "@t3tools/client-runtime/model-favorites";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

vi.mock("expo-sqlite/kv-store", () => ({
  default: { getItemSync: vi.fn(() => null), setItemSync: vi.fn() },
}));

import { buildModelOptions, groupByProvider, type ModelOption } from "../../lib/modelOptions";
import { buildModelOptionMakerCatalog } from "./modelMakerCatalog";
import {
  useThreadSettingsCatalogItems,
  type ThreadSettingsCatalogRowItem,
  type ThreadSettingsCatalogSession,
} from "./use-thread-settings-catalog-items";

const NOW = Date.parse("2026-11-17T08:00:00.000Z");
const MODEL = "claude-opus-5-5";

function makeAccount(instanceId: string, displayName: string, usedPercent: number): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make("claudeAgent"),
    displayName,
    continuation: { groupKey: "claude:home:/synthetic/.claude" },
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-11-17T08:00:00.000Z",
    models: [{ slug: MODEL, name: "Claude Opus 5.5", isCustom: false, capabilities: null }],
    slashCommands: [],
    skills: [],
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
  };
}

function toOptions(providers: ReadonlyArray<ServerProvider>): ModelOption[] {
  return providers.map((provider) => ({
    key: `${provider.instanceId}:${MODEL}`,
    providerKey: provider.instanceId,
    providerDriver: provider.driver,
    providerLabel: provider.displayName ?? provider.driver,
    label: "Claude Opus 5.5",
    subtitle: "",
    isLegacy: false,
    isDefault: false,
    capabilities: null,
    selection: { instanceId: provider.instanceId, model: MODEL },
  }));
}

let root: Root;
let latestItems: ReadonlyArray<ThreadSettingsCatalogRowItem> = [];

function Probe({ session }: { readonly session: ThreadSettingsCatalogSession }) {
  const items = useThreadSettingsCatalogItems(session);
  useLayoutEffect(() => {
    latestItems = items;
  });
  return null;
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  latestItems = [];
  root = createRoot(document.createElement("div"));
});

afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});

describe("useThreadSettingsCatalogItems", () => {
  it("offers every detected Step Code model and stages Step 5 on the Step Plan", () => {
    const provider = (
      id: string,
      displayName: string,
      models: ServerProvider["models"],
    ): ServerProvider => ({
      instanceId: ProviderInstanceId.make(id),
      driver: ProviderDriverKind.make(id),
      displayName,
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-11-30T00:00:00.000Z",
      models,
      slashCommands: [],
      skills: [],
    });
    const model = (slug: string, name: string, subProvider?: string) => ({
      slug,
      name,
      subProvider,
      isCustom: false,
      capabilities: null,
    });
    const gateway = provider("opencode", "OpenCode", [
      model("opencode-go/step-5", "Step 5", "OpenCode Go"),
      model("openrouter/stepfun/step-5", "Step 5", "OpenRouter"),
    ]);
    const step = provider("stepCode", "Step Code", [
      model("default", "Step Code default"),
      ...[
        "step-3.7-flash",
        "step-3.5-flash-2603",
        "step-3.5-flash",
        "step-5",
        "step-5-preview",
      ].map((id) => model(`step/${id}`, id, "step")),
    ]);
    const providers = [gateway, step];
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        ...DEFAULT_SERVER_SETTINGS.providerInstances,
        [gateway.instanceId]: { driver: gateway.driver, config: { enabled: true } },
      },
    };
    const options = buildModelOptions(
      { settings, providers } as unknown as ServerConfig,
      null,
      undefined,
      null,
    );
    const catalog = buildModelOptionMakerCatalog(options, {
      providers,
      providerInstances: settings.providerInstances,
    });
    const step5 = catalog.groups
      .flatMap(({ models }) => models)
      .find(({ name }) => name === "Step 5");
    const session: ThreadSettingsCatalogSession = {
      providers,
      accountSession: { now: NOW, instanceId: null, balance: true, selection: null },
      makerGroups: catalog.groups,
      providerGroups: groupByProvider(options),
      displayedOption: null,
      routeMemory: step5
        ? {
            [step5.key]: { instanceId: gateway.instanceId, slug: "opencode-go/step-5" },
          }
        : {},
      favoriteKeys: new Set(),
      isApplied: () => false,
      isDisplayed: () => false,
      manageHidden: false,
      providerExpansionOverrides: new Set(),
      providerFilter: "maker:stepfun",
      searchQuery: "",
      showLegacy: false,
    };
    act(() => root.render(<Probe session={session} />));
    expect(latestItems.find((item) => item.kind === "provider")).toMatchObject({
      provider: { label: "StepFun", driver: "stepCode", modelCount: 5 },
    });
    const rows = latestItems.filter((item) => item.kind === "model");
    expect(rows.map(({ option }) => [option.label, !!option.isPreview])).toEqual(
      expect.arrayContaining([
        ["Step Code default", false],
        ["Step 5", false],
        ["Step 5", true],
        ["Step 3.7 Flash", false],
        ["Step 3.5 Flash", false],
      ]),
    );
    expect(
      rows.find(({ option }) => option.label === "Step 3.5 Flash")?.option.selection.model,
    ).toBe("step/step-3.5-flash");
    const selection = { instanceId: step.instanceId, model: "step/step-5" };
    const step5Row = rows.find(({ option }) => option.label === "Step 5");
    expect(step5Row?.option.selection).toEqual(selection);
    expect(step5Row?.routes?.map((route) => route.selection)).toEqual([
      selection,
      { instanceId: gateway.instanceId, model: "opencode-go/step-5" },
      { instanceId: gateway.instanceId, model: "openrouter/stepfun/step-5" },
    ]);
    act(() =>
      root.render(<Probe session={{ ...session, providerFilter: null, searchQuery: "step-5" }} />),
    );
    expect(
      latestItems.find((item) => item.kind === "model" && item.option.label === "Step 5"),
    ).toMatchObject({
      option: { selection },
    });
  });

  it("updates model rows when account limits or the staged account/route change", () => {
    const first = makeAccount("claudeAgent", "Max 1", 90);
    const second = makeAccount("claudeAgent_work", "Max 2", 10);
    const providers = [first, second];
    const allOptions = toOptions(providers);
    const catalog = buildModelOptionMakerCatalog(allOptions, { providers });

    const favoriteKeys = new Set<string>();
    const providerExpansionOverrides = new Set<string>();
    const isApplied = (option: ModelOption) => option.key === allOptions[0]!.key;
    const isDisplayed = (option: ModelOption) => option.key === allOptions[0]!.key;

    const baseSession: ThreadSettingsCatalogSession = {
      providers,
      accountSession: { now: NOW, instanceId: null, balance: true, selection: null },
      makerGroups: catalog.groups,
      providerGroups: [],
      displayedOption: null,
      routeMemory: {},
      favoriteKeys,
      isApplied,
      isDisplayed,
      manageHidden: false,
      providerExpansionOverrides,
      providerFilter: null,
      searchQuery: "",
      showLegacy: false,
    };

    act(() => root.render(<Probe session={baseSession} />));
    const initialModel = latestItems.find((item) => item.kind === "model");
    expect(initialModel?.kind === "model" && initialModel.option.selection.instanceId).toBe(
      "claudeAgent_work",
    );

    // Switching accountSession (e.g. picking Max 1 in Runs in) must update the row immediately.
    act(() =>
      root.render(
        <Probe
          session={{
            ...baseSession,
            accountSession: { now: NOW, instanceId: "claudeAgent", balance: true, selection: null },
          }}
        />,
      ),
    );
    const afterAccountPin = latestItems.find((item) => item.kind === "model");
    expect(afterAccountPin?.kind === "model" && afterAccountPin.option.selection.instanceId).toBe(
      "claudeAgent",
    );

    // Updating provider usage limits while the sheet stays open must update the balanced route.
    const flippedProviders = [
      makeAccount("claudeAgent", "Max 1", 5),
      makeAccount("claudeAgent_work", "Max 2", 95),
    ];
    act(() =>
      root.render(
        <Probe
          session={{
            ...baseSession,
            providers: flippedProviders,
          }}
        />,
      ),
    );
    const afterLimitsUpdate = latestItems.find((item) => item.kind === "model");
    expect(
      afterLimitsUpdate?.kind === "model" && afterLimitsUpdate.option.selection.instanceId,
    ).toBe("claudeAgent");
  });

  it("lists favorites in the order the user set, not by maker", () => {
    const claude = makeAccount("claudeAgent", "Max 1", 10);
    const codex: ServerProvider = {
      ...makeAccount("codex", "Codex Work", 10),
      driver: ProviderDriverKind.make("codex"),
      continuation: { groupKey: "codex:home:/synthetic/.codex" },
      models: [{ slug: "gpt-6.2-sol", name: "GPT-6.2-Sol", isCustom: false, capabilities: null }],
    };
    const providers = [claude, codex];
    const options: ModelOption[] = [
      ...toOptions([claude]),
      {
        ...toOptions([codex])[0]!,
        key: "codex:gpt-6.2-sol",
        label: "GPT-6.2-Sol",
        selection: { instanceId: codex.instanceId, model: "gpt-6.2-sol" },
      },
    ];
    const catalog = buildModelOptionMakerCatalog(options, { providers });
    const session = (favoriteKeys: ReadonlySet<string>): ThreadSettingsCatalogSession => ({
      providers,
      accountSession: { now: NOW, instanceId: null, balance: true, selection: null },
      makerGroups: catalog.groups,
      providerGroups: [],
      displayedOption: null,
      routeMemory: {},
      favoriteKeys,
      isApplied: () => false,
      isDisplayed: () => false,
      manageHidden: false,
      providerExpansionOverrides: new Set(),
      providerFilter: null,
      searchQuery: "",
      showLegacy: false,
    });
    const favoriteLabels = () =>
      latestItems.flatMap((item) =>
        item.kind === "model" && item.key.startsWith("favorite:") ? [item.option.label] : [],
      );

    for (const order of [
      ["claudeAgent:claude-opus-5-5", "codex:gpt-6.2-sol"],
      ["codex:gpt-6.2-sol", "claudeAgent:claude-opus-5-5"],
    ]) {
      act(() => root.render(<Probe session={session(new Set(order))} />));
      expect(favoriteLabels()).toEqual(
        order.map((key) => (key.startsWith("codex") ? "GPT-6.2-Sol" : "Claude Opus 5.5")),
      );
    }
  });

  it("folds multi-plan providers into one row per model across Favorites, search, and browsing (real Mac snapshot)", () => {
    const snapNow = Date.parse("2026-12-03T22:44:20.485Z");
    const claudeMax1: ServerProvider = {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      driver: ProviderDriverKind.make("claudeAgent"),
      displayName: "Max 1",
      continuation: { groupKey: "claude:home:/synthetic/.claude" },
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated", label: "Claude Ultra Subscription" },
      checkedAt: "2026-12-03T22:40:34.060Z",
      models: [
        {
          slug: "claude-opus-5-5",
          name: "Claude Opus 5.5",
          isCustom: false,
          isDefault: true,
          capabilities: { compaction: { kind: "window", tokens: 512000 } },
        },
        { slug: "claude-fable-5-2", name: "Claude Fable 5.2", isCustom: false, capabilities: null },
      ],
      slashCommands: [],
      skills: [],
      usageLimits: {
        checkedAt: "2026-12-03T22:40:34.060Z",
        windows: [
          {
            id: "seven_day",
            kind: "weekly",
            label: "Weekly",
            usedPercent: 35,
            resetsAt: "2026-12-09T12:00:00.271Z",
            windowDurationMins: 10_080,
          },
          {
            id: "seven_day_fable",
            kind: "weekly",
            label: "Weekly · Fable",
            usedPercent: 45,
            resetsAt: "2026-12-09T12:00:00.271Z",
            windowDurationMins: 10_080,
          },
        ],
      },
    };
    const claudeMax2: ServerProvider = {
      ...claudeMax1,
      instanceId: ProviderInstanceId.make("claudeAgent_work"),
      displayName: "Max 2",
      models: claudeMax1.models.map((row) =>
        row.slug === "claude-opus-5-5"
          ? {
              ...row,
              capabilities: { compaction: { kind: "window" as const, tokens: 350000 } },
            }
          : row,
      ),
      usageLimits: {
        checkedAt: "2026-12-03T22:40:34.335Z",
        windows: [
          {
            id: "seven_day",
            kind: "weekly",
            label: "Weekly",
            usedPercent: 22,
            resetsAt: "2026-12-10T14:00:00.419Z",
            windowDurationMins: 10_080,
          },
          {
            id: "seven_day_fable",
            kind: "weekly",
            label: "Weekly · Fable",
            usedPercent: 39,
            resetsAt: "2026-12-10T14:00:00.419Z",
            windowDurationMins: 10_080,
          },
        ],
      },
    };
    const codexPro10: ServerProvider = {
      instanceId: ProviderInstanceId.make("codex"),
      driver: ProviderDriverKind.make("codex"),
      displayName: "Home",
      continuation: { groupKey: "codex:home:/synthetic/.codex" },
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated", label: "ChatGPT Pro 10x Subscription" },
      checkedAt: "2026-12-03T22:40:33.598Z",
      models: [
        {
          slug: "gpt-6.2-astra",
          name: "GPT-6.2-Astra",
          isCustom: false,
          capabilities: { contextWindow: 272000, compaction: { kind: "estimate", tokens: 244800 } },
        },
        { slug: "gpt-6.2-sol", name: "GPT-6.2-Sol", isCustom: false, capabilities: null },
      ],
      slashCommands: [],
      skills: [],
      usageLimits: {
        checkedAt: "2026-12-03T22:40:33.598Z",
        windows: [
          {
            id: "seven_day",
            kind: "weekly",
            label: "Weekly",
            usedPercent: 31,
            resetsAt: "2026-12-10T07:45:49.000Z",
            windowDurationMins: 10_080,
          },
        ],
      },
    };
    const codexPro20: ServerProvider = {
      ...codexPro10,
      instanceId: ProviderInstanceId.make("codex_work"),
      displayName: "Work",
      models: codexPro10.models.map((row) =>
        row.slug === "gpt-6.2-astra"
          ? {
              ...row,
              capabilities: {
                contextWindow: 272000,
                compaction: { kind: "estimate" as const, tokens: 450000 },
              },
            }
          : row,
      ),
      auth: { status: "authenticated", label: "ChatGPT Pro 20x Subscription" },
      usageLimits: {
        checkedAt: "2026-12-03T22:40:33.594Z",
        windows: [
          {
            id: "seven_day",
            kind: "weekly",
            label: "Weekly",
            usedPercent: 24,
            resetsAt: "2026-12-10T07:36:29.000Z",
            windowDurationMins: 10_080,
          },
        ],
      },
    };
    // Real order from Mac server: antigravity_pro appears BEFORE antigravity, with distinct continuation keys.
    const googlePro: ServerProvider = {
      instanceId: ProviderInstanceId.make("antigravity_pro"),
      driver: ProviderDriverKind.make("antigravity"),
      displayName: "Google Pro",
      continuation: { groupKey: "antigravity:instance:antigravity_pro" },
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated", type: "oauth-personal", label: "Google AI Pro" },
      checkedAt: "2026-12-03T22:28:59.995Z",
      models: [
        {
          slug: "gemini-4-neon",
          name: "Gemini 4 Neon",
          isCustom: false,
          isDefault: true,
          capabilities: { contextWindow: 1000000 },
        },
        { slug: "claude-opus-5-5", name: "Claude Opus 5.5", isCustom: false, capabilities: null },
      ],
      slashCommands: [],
      skills: [],
      usageLimits: {
        checkedAt: "2026-12-03T22:28:59.995Z",
        unavailable: {
          reason: "unsupported",
          message: "Google doesn't share limits with apps yet",
        },
        windows: [],
      },
    };
    const googleUltra: ServerProvider = {
      ...googlePro,
      instanceId: ProviderInstanceId.make("antigravity"),
      displayName: "Google Ultra",
      continuation: { groupKey: "antigravity:instance:antigravity" },
      auth: { status: "authenticated", type: "oauth-personal", label: "Google AI Ultra" },
      usageLimits: {
        checkedAt: "2026-12-03T22:29:10.469Z",
        windows: [
          {
            id: "gemini-5h",
            kind: "session",
            label: "Gemini · 5-hour",
            modelIds: ["gemini-4-neon"],
            usedPercent: 5.16,
            limited: false,
            resetsAt: "2026-12-04T02:03:44.000Z",
            windowDurationMins: 300,
          },
          {
            id: "gemini-weekly",
            kind: "weekly",
            label: "Gemini · Weekly",
            modelIds: ["gemini-4-neon"],
            usedPercent: 23.56,
            limited: false,
            resetsAt: "2026-12-08T06:10:11.000Z",
            windowDurationMins: 10_080,
          },
        ],
      },
    };
    const devin: ServerProvider = {
      instanceId: ProviderInstanceId.make("acpRegistry_devin"),
      driver: ProviderDriverKind.make("acpRegistry"),
      displayName: "Devin",
      continuation: { groupKey: "acpRegistry:instance:acpRegistry_devin" },
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-12-03T22:40:35.000Z",
      models: [
        {
          slug: "claude-opus-5-5-medium",
          name: "Claude Opus 5.5",
          isCustom: false,
          capabilities: null,
        },
      ],
      slashCommands: [],
      skills: [],
    };
    const grok1: ServerProvider = {
      instanceId: ProviderInstanceId.make("grok_grok_build"),
      driver: ProviderDriverKind.make("grok"),
      displayName: "Home",
      continuation: { groupKey: "grok:home:/synthetic/.grok" },
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-12-03T22:40:35.960Z",
      models: [{ slug: "grok-4.7", name: "Grok 4.7", isCustom: false, capabilities: null }],
      slashCommands: [],
      skills: [],
      usageLimits: {
        checkedAt: "2026-12-03T22:40:35.960Z",
        windows: [
          {
            id: "seven_day",
            kind: "weekly",
            label: "Weekly",
            usedPercent: 11.85,
            limited: false,
            resetsAt: "2026-12-07T23:37:00.000Z",
            windowDurationMins: 10_080,
          },
        ],
      },
    };
    const grok2: ServerProvider = {
      ...grok1,
      instanceId: ProviderInstanceId.make("grok_work"),
      displayName: "Work",
      usageLimits: {
        checkedAt: "2026-12-03T22:40:35.946Z",
        windows: [
          {
            id: "seven_day",
            kind: "weekly",
            label: "Weekly",
            usedPercent: 100,
            limited: true,
            resetsAt: "2026-12-04T23:51:17.000Z",
            windowDurationMins: 10_080,
          },
        ],
      },
    };

    const runWithProviders = (
      providers: ReadonlyArray<ServerProvider>,
      overrides: Partial<ThreadSettingsCatalogSession> = {},
    ) => {
      const macId = EnvironmentId.make("mac");
      const settings = {
        ...DEFAULT_SERVER_SETTINGS,
        providerInstances: Object.fromEntries(
          providers.map((p) => [
            p.instanceId,
            {
              driver: p.driver,
              enabled: true,
              config: p.instanceId === "acpRegistry_devin" ? { agentId: "devin" } : {},
            },
          ]),
        ),
        favorites: [
          { provider: ProviderInstanceId.make("claudeAgent"), model: "claude-opus-5-5" },
          { provider: ProviderInstanceId.make("antigravity"), model: "gemini-4-neon" },
          { provider: ProviderInstanceId.make("codex_work"), model: "gpt-6.2-astra" },
          { provider: ProviderInstanceId.make("claudeAgent"), model: "claude-fable-5-2" },
          { provider: ProviderInstanceId.make("codex_work"), model: "gpt-6.2-sol" },
        ],
      };
      const config = { settings, providers } as unknown as ServerConfig;
      const options = buildModelOptions(config, null, undefined, null);
      const starred = favoriteModelOptions(
        options,
        new Map([[macId, { providers, settings }]]),
        macId,
        [],
      );
      const favoriteKeys = new Set(starred.map((option) => option.key));
      const catalog = buildModelOptionMakerCatalog(options, {
        providers,
        providerInstances: settings.providerInstances,
        favorites: starred.map(({ selection }) => ({
          instanceId: selection.instanceId,
          slug: selection.model,
        })),
        search: overrides.searchQuery ?? "",
      });
      const session: ThreadSettingsCatalogSession = {
        providers,
        accountSession: { now: snapNow, instanceId: null, balance: true, selection: null },
        makerGroups: catalog.groups,
        providerGroups: groupByProvider(options),
        displayedOption: null,
        routeMemory: {},
        favoriteKeys,
        isApplied: () => false,
        isDisplayed: () => false,
        manageHidden: false,
        providerExpansionOverrides: new Set(),
        providerFilter: null,
        searchQuery: "",
        showLegacy: false,
        ...overrides,
      };
      act(() => root.render(<Probe session={session} />));
      return latestItems;
    };

    const providers = [
      codexPro10,
      codexPro20,
      claudeMax1,
      claudeMax2,
      googlePro,
      googleUltra,
      grok1,
      grok2,
      devin,
    ];
    const items = runWithProviders(providers);
    const favRows = items.flatMap((item) =>
      item.kind === "model" && item.key.startsWith("favorite:")
        ? [
            {
              label: item.option.label,
              subtitle: item.option.subtitle,
              isDefault: item.option.isDefault,
            },
          ]
        : [],
    );
    // Exactly 5 favorite rows (one per model per provider), never duplicated per plan.
    expect(favRows).toEqual([
      { label: "Claude Opus 5.5", subtitle: "Max 1", isDefault: true },
      { label: "Gemini 4 Neon", subtitle: "Google Ultra", isDefault: true },
      { label: "GPT-6.2-Astra", subtitle: "Work", isDefault: false },
      { label: "Claude Fable 5.2", subtitle: "Max 1", isDefault: false },
      { label: "GPT-6.2-Sol", subtitle: "Work", isDefault: false },
    ]);
    // Reversing provider order must produce the exact same plan picks.
    const reversedProviders = providers.reduceRight<ServerProvider[]>((acc, entry) => {
      acc.push(entry);
      return acc;
    }, []);
    const reversedItems = runWithProviders(reversedProviders);
    const reversedFavRows = reversedItems.flatMap((item) =>
      item.kind === "model" && item.key.startsWith("favorite:")
        ? [
            {
              label: item.option.label,
              subtitle: item.option.subtitle,
              isDefault: item.option.isDefault,
            },
          ]
        : [],
    );
    expect(reversedFavRows).toEqual(favRows);

    // Search for "opus": one row per harness (Claude Code, Antigravity, Devin), never per plan.
    const opusSearch = runWithProviders(providers, { searchQuery: "opus" }).flatMap((item) =>
      item.kind === "model" ? [{ label: item.option.label, subtitle: item.option.subtitle }] : [],
    );
    expect(opusSearch).toEqual([
      { label: "Claude Opus 5.5", subtitle: "Max 1" },
      { label: "Claude Opus 5.5", subtitle: "Google Ultra" },
      { label: "Claude Opus 5.5", subtitle: "Devin" },
    ]);

    // Search for "gemini 4 neon": one row ("Google Ultra"), never both Google Ultra and Google Pro.
    const geminiSearch = runWithProviders(providers, { searchQuery: "gemini 4 neon" }).flatMap(
      (item) =>
        item.kind === "model" ? [{ label: item.option.label, subtitle: item.option.subtitle }] : [],
    );
    expect(geminiSearch).toEqual([{ label: "Gemini 4 Neon", subtitle: "Google Ultra" }]);

    // Running chat or hand-picked pin wins for its provider, still one row.
    const pinnedMax2 = runWithProviders(providers, {
      accountSession: {
        now: snapNow,
        instanceId: "claudeAgent_work",
        balance: true,
        selection: null,
      },
    }).flatMap((item) =>
      item.kind === "model" &&
      item.key.startsWith("favorite:") &&
      item.option.label === "Claude Opus 5.5"
        ? [item.option.subtitle]
        : [],
    );
    expect(pinnedMax2).toEqual(["Max 2"]);

    const pinnedGooglePro = runWithProviders(providers, {
      accountSession: {
        now: snapNow,
        instanceId: "antigravity_pro",
        balance: true,
        selection: null,
      },
    }).flatMap((item) =>
      item.kind === "model" &&
      item.key.startsWith("favorite:") &&
      item.option.label === "Gemini 4 Neon"
        ? [item.option.subtitle]
        : [],
    );
    expect(pinnedGooglePro).toEqual(["Google Pro"]);

    // With balancing off, still folds into one row per provider.
    const balanceOff = runWithProviders(providers, {
      accountSession: { now: snapNow, instanceId: null, balance: false, selection: null },
    }).flatMap((item) =>
      item.kind === "model" && item.key.startsWith("favorite:") ? [item.option.label] : [],
    );
    expect(balanceOff).toEqual([
      "Claude Opus 5.5",
      "Gemini 4 Neon",
      "GPT-6.2-Astra",
      "Claude Fable 5.2",
      "GPT-6.2-Sol",
    ]);

    // Searching a folded plan's name ("max 2", "google pro") still finds the single row.
    const max2Search = runWithProviders(providers, { searchQuery: "max 2" }).flatMap((item) =>
      item.kind === "model" ? [{ label: item.option.label, subtitle: item.option.subtitle }] : [],
    );
    expect(max2Search).toEqual([
      { label: "Claude Opus 5.5", subtitle: "Max 1" },
      { label: "Claude Fable 5.2", subtitle: "Max 1" },
    ]);

    // Folded favorite rows carry every plan's option in `routes` so unstarring clears every plan.
    const opusFav = items.find(
      (item) =>
        item.kind === "model" &&
        item.key.startsWith("favorite:") &&
        item.option.label === "Claude Opus 5.5",
    );
    expect(
      opusFav?.kind === "model"
        ? opusFav.routes?.map((option) => option.selection.instanceId).sort()
        : [],
    ).toEqual(["claudeAgent", "claudeAgent_work"]);

    // Tower snapshot with separate own sign-ins (unlinked Claude + separate Google profiles):
    // still folds into one row per model per provider.
    const towerProviders = [
      { ...claudeMax2, continuation: { groupKey: "claude:home:/tower/.claude-max2" } },
      { ...claudeMax1, continuation: { groupKey: "claude:home:/tower/.claude" } },
      googlePro,
      googleUltra,
    ];
    const towerFavs = runWithProviders(towerProviders).flatMap((item) =>
      item.kind === "model" && item.key.startsWith("favorite:")
        ? [{ label: item.option.label, subtitle: item.option.subtitle }]
        : [],
    );
    expect(towerFavs).toEqual([
      { label: "Claude Opus 5.5", subtitle: "Max 1" },
      { label: "Gemini 4 Neon", subtitle: "Google Ultra" },
      { label: "Claude Fable 5.2", subtitle: "Max 1" },
    ]);
  });

  it("keeps a pinned account when its model is temporarily unavailable", () => {
    const first = makeAccount("claudeAgent", "Max 1", 20);
    const second = makeAccount("claudeAgent_work", "Max 2", 20);
    const options = toOptions([first, second]).map((option) =>
      option.selection.instanceId === second.instanceId
        ? { ...option, isUnavailable: true }
        : option,
    );
    const catalog = buildModelOptionMakerCatalog(options, {
      providers: [first, second],
      selected: [{ instanceId: second.instanceId, slug: MODEL }],
    });
    const renderMode = (overrides: { providerFilter: string | null; searchQuery: string }) => {
      act(() => {
        root.render(
          <Probe
            session={{
              providers: [first, second],
              accountSession: { now: NOW, instanceId: second.instanceId, balance: true },
              makerGroups: catalog.groups,
              providerGroups: groupByProvider(options),
              displayedOption: options[1]!,
              routeMemory: {},
              favoriteKeys: new Set(options.map((option) => option.key)),
              isApplied: () => false,
              isDisplayed: () => false,
              manageHidden: false,
              providerExpansionOverrides: new Set(),
              showLegacy: false,
              ...overrides,
            }}
          />,
        );
      });
      return latestItems.flatMap((item) =>
        item.kind === "model"
          ? [
              {
                instanceId: item.option.selection.instanceId,
                isUnavailable: item.option.isUnavailable,
              },
            ]
          : [],
      );
    };

    expect(renderMode({ providerFilter: null, searchQuery: "opus" })).toEqual([
      { instanceId: second.instanceId, isUnavailable: true },
    ]);
    expect(renderMode({ providerFilter: "@favorites", searchQuery: "" })).toEqual([
      { instanceId: second.instanceId, isUnavailable: true },
    ]);
  });

  it("names the same plan across browsing, Favorites, and search for an unpinned active model", () => {
    const max1 = makeAccount("claudeAgent", "Max 1", 35);
    const max2 = {
      ...makeAccount("claudeAgent_work", "Max 2", 22),
      usageLimits: {
        checkedAt: "2026-11-17T08:00:00.000Z",
        windows: [
          {
            id: "seven_day",
            kind: "weekly" as const,
            label: "Weekly",
            usedPercent: 22,
            resetsAt: "2026-11-24T06:00:00.000Z",
            windowDurationMins: 10_080,
          },
        ],
      },
    };
    const options = toOptions([max1, max2]);
    const catalog = buildModelOptionMakerCatalog(options, {
      providers: [max1, max2],
      selected: [{ instanceId: max2.instanceId, slug: MODEL }],
    });
    const run = (overrides: {
      providerFilter: string | null;
      searchQuery: string;
      keptInstanceId: string | null;
      balance?: boolean;
    }) => {
      act(() => {
        root.render(
          <Probe
            session={{
              providers: [max1, max2],
              accountSession: {
                now: NOW,
                instanceId: overrides.keptInstanceId,
                balance: overrides.balance ?? true,
              },
              makerGroups: catalog.groups,
              providerGroups: groupByProvider(options),
              // Draft is seeded on Max 2, unpinned when keptInstanceId is null.
              displayedOption: options[1]!,
              routeMemory: {},
              favoriteKeys: new Set(options.map((option) => option.key)),
              isApplied: () => false,
              isDisplayed: () => false,
              manageHidden: false,
              providerExpansionOverrides: new Set(),
              providerFilter: overrides.providerFilter,
              searchQuery: overrides.searchQuery,
              showLegacy: false,
            }}
          />,
        );
      });
      return latestItems
        .filter((item) => item.kind === "model")
        .map((item) => ({ key: item.key, instanceId: item.option.selection.instanceId }));
    };

    // Unpinned draft seeded on Max 2: browsing, Favorites, and Search all agree on Max 1
    // whether balancing is on or off.
    for (const balance of [true, false]) {
      const unpinnedBrowse = run({
        providerFilter: null,
        searchQuery: "",
        keptInstanceId: null,
        balance,
      });
      const unpinnedFav = unpinnedBrowse.find((row) => row.key.startsWith("favorite:"));
      const unpinnedMaker = unpinnedBrowse.find((row) => !row.key.startsWith("favorite:"));
      const unpinnedSearch = run({
        providerFilter: null,
        searchQuery: "opus",
        keptInstanceId: null,
        balance,
      });
      expect(unpinnedMaker?.instanceId).toBe("claudeAgent");
      expect(unpinnedFav?.instanceId).toBe("claudeAgent");
      expect(unpinnedSearch[0]?.instanceId).toBe("claudeAgent");
    }

    // Pinned to Max 2: browsing, Favorites, and Search all agree on Max 2.
    const pinnedBrowse = run({
      providerFilter: null,
      searchQuery: "",
      keptInstanceId: max2.instanceId,
    });
    const pinnedMaker = pinnedBrowse.find((row) => !row.key.startsWith("favorite:"));
    const pinnedSearch = run({
      providerFilter: null,
      searchQuery: "opus",
      keptInstanceId: max2.instanceId,
    });
    expect(pinnedMaker?.instanceId).toBe("claudeAgent_work");
    expect(pinnedSearch[0]?.instanceId).toBe("claudeAgent_work");
  });

  it("keeps collapsed non-primary maker model counts accurate and expands rows on override or search", () => {
    const deepseek = {
      instanceId: ProviderInstanceId.make("opencode"),
      driver: ProviderDriverKind.make("opencode"),
      displayName: "OpenCode",
      enabled: true,
      installed: true,
      version: null,
      status: "ready" as const,
      auth: { status: "authenticated" as const },
      checkedAt: "2026-11-17T08:00:00.000Z",
      models: [
        {
          slug: "openrouter/deepseek/deepseek-v4",
          name: "DeepSeek V4",
          isCustom: false,
          capabilities: null,
        },
        {
          slug: "openrouter/deepseek/deepseek-v4-lite",
          name: "DeepSeek V4 Lite",
          isCustom: false,
          capabilities: null,
        },
      ],
      slashCommands: [],
      skills: [],
    };
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        ...DEFAULT_SERVER_SETTINGS.providerInstances,
        [deepseek.instanceId]: { driver: deepseek.driver, config: { enabled: true } },
      },
    };
    const options = buildModelOptions(
      { settings, providers: [deepseek] } as unknown as ServerConfig,
      null,
      undefined,
      null,
    );
    const catalog = buildModelOptionMakerCatalog(options, {
      providers: [deepseek],
      providerInstances: settings.providerInstances,
    });
    const renderSession = (overrides: {
      providerExpansionOverrides?: ReadonlySet<string>;
      searchQuery?: string;
    }) => {
      act(() => {
        root.render(
          <Probe
            session={{
              providers: [deepseek],
              accountSession: { now: NOW, instanceId: null, balance: true },
              makerGroups: catalog.groups,
              providerGroups: groupByProvider(options),
              displayedOption: null,
              routeMemory: {},
              favoriteKeys: new Set(),
              isApplied: () => false,
              isDisplayed: () => false,
              manageHidden: false,
              providerExpansionOverrides: overrides.providerExpansionOverrides ?? new Set(),
              providerFilter: null,
              searchQuery: overrides.searchQuery ?? "",
              showLegacy: false,
            }}
          />,
        );
      });
      return latestItems;
    };

    const collapsedItems = renderSession({});
    expect(collapsedItems).toHaveLength(1);
    expect(collapsedItems[0]).toMatchObject({
      kind: "provider",
      provider: { key: "maker:deepseek", collapsed: true, modelCount: 2, models: [] },
    });

    const expandedItems = renderSession({
      providerExpansionOverrides: new Set(["maker:deepseek"]),
    });
    expect(expandedItems.filter((item) => item.kind === "model")).toHaveLength(2);
    expect(expandedItems[0]).toMatchObject({
      kind: "provider",
      provider: { key: "maker:deepseek", collapsed: false, modelCount: 2 },
    });

    const searchedItems = renderSession({ searchQuery: "deepseek" });
    expect(searchedItems.filter((item) => item.kind === "model")).toHaveLength(2);
  });

  it("keeps mobile browsing, Favorites, and Search aligned on Claude Code first and falls back to Google Ultra when both Claude accounts are tight or out", () => {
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
      displayName: string,
      usageLimits?: ServerProvider["usageLimits"],
    ): ServerProvider => ({
      ...makeAccount(instanceId, displayName, 0),
      models: [{ slug: sonnet, name: "Claude Sonnet 5.5", isCustom: false, capabilities: null }],
      usageLimits,
    });
    const googleUltra: ServerProvider = {
      instanceId: ProviderInstanceId.make("antigravity"),
      driver: ProviderDriverKind.make("antigravity"),
      displayName: "Google Ultra",
      continuation: { groupKey: "antigravity:instance:antigravity" },
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated", type: "oauth-personal", label: "Google AI Ultra" },
      checkedAt: "2026-11-17T08:00:00.000Z",
      models: [{ slug: sonnet, name: "Claude Sonnet 5.5", isCustom: false, capabilities: null }],
      slashCommands: [],
      skills: [],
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

    const runScenario = (
      providers: ReadonlyArray<ServerProvider>,
      overrides: Partial<ThreadSettingsCatalogSession> = {},
    ) => {
      const settings = {
        ...DEFAULT_SERVER_SETTINGS,
        providerInstances: Object.fromEntries(
          providers.map((p) => [p.instanceId, { driver: p.driver, enabled: true, config: {} }]),
        ),
      };
      const options = buildModelOptions(
        { settings, providers } as unknown as ServerConfig,
        null,
        undefined,
        null,
      );
      const catalog = buildModelOptionMakerCatalog(options, {
        providers,
        providerInstances: settings.providerInstances,
        favorites: [{ instanceId: "claudeAgent", slug: sonnet }],
        search: overrides.searchQuery,
      });
      const sonnetModel = catalog.groups.flatMap((g) => g.models)[0]!;
      act(() => {
        root.render(
          <Probe
            session={{
              providers,
              accountSession: { now: NOW, instanceId: null, balance: true, selection: null },
              makerGroups: catalog.groups,
              providerGroups: groupByProvider(options),
              displayedOption: null,
              routeMemory: {
                [sonnetModel.key]: {
                  instanceId: "antigravity",
                  slug: sonnet,
                  over: { instanceId: "claudeAgent", slug: sonnet },
                },
              },
              favoriteKeys: new Set([`claudeAgent:${sonnet}`]),
              isApplied: () => false,
              isDisplayed: () => false,
              manageHidden: false,
              providerExpansionOverrides: new Set(),
              providerFilter: null,
              searchQuery: "",
              showLegacy: false,
              ...overrides,
            }}
          />,
        );
      });
      return latestItems;
    };

    // 1. Max 1 open (24%), Max 2 unknown, remembered Google Ultra -> Claude Code in browsing, Favorites, and first in Search.
    const normalProviders = [
      makeClaude("claudeAgent", "Max 1", claudeUsage(76)),
      makeClaude("claudeAgent_work", "Max 2", undefined),
      googleUltra,
    ];
    const normalBrowse = runScenario(normalProviders, { providerFilter: "maker:anthropic" });
    expect(normalBrowse.find((item) => item.kind === "model")?.option.selection.instanceId).toBe(
      "claudeAgent",
    );
    const normalFavs = runScenario(normalProviders, { providerFilter: "@favorites" });
    expect(normalFavs.find((item) => item.kind === "model")?.option.selection.instanceId).toBe(
      "claudeAgent",
    );
    const normalSearch = runScenario(normalProviders, { searchQuery: "sonnet" });
    expect(
      normalSearch
        .filter((item) => item.kind === "model")
        .map((item) => item.option.selection.instanceId),
    ).toEqual(["claudeAgent", "antigravity"]);

    // 2. Both Claude accounts tight/out, Google Ultra open -> Google Ultra in browsing, Favorites, and first in Search.
    const exhaustedProviders = [
      makeClaude("claudeAgent", "Max 1", claudeUsage(97)),
      makeClaude("claudeAgent_work", "Max 2", claudeUsage(100, true)),
      googleUltra,
    ];
    const exhaustedBrowse = runScenario(exhaustedProviders, { providerFilter: "maker:anthropic" });
    expect(exhaustedBrowse.find((item) => item.kind === "model")?.option.selection.instanceId).toBe(
      "antigravity",
    );
    const exhaustedFavs = runScenario(exhaustedProviders, { providerFilter: "@favorites" });
    expect(exhaustedFavs.find((item) => item.kind === "model")?.option.selection.instanceId).toBe(
      "antigravity",
    );
    const exhaustedSearch = runScenario(exhaustedProviders, { searchQuery: "sonnet" });
    expect(
      exhaustedSearch
        .filter((item) => item.kind === "model")
        .map((item) => item.option.selection.instanceId),
    ).toEqual(["antigravity", "claudeAgent"]);
  });
});
