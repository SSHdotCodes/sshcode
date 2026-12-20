import { describe, expect, it } from "vite-plus/test";

import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ModelFavorite as ModelFavoriteSchema,
  type ProviderOptionSelection,
} from "@t3tools/contracts";

import type { ModelOption } from "../../lib/modelOptions";
import {
  canCommitPendingModel,
  favoriteModelOptions,
  favoriteToFirst,
  favoritesFirst,
  modelMatchesCatalogQuery,
  orderFavoriteRows,
  pendingModelAfterPress,
  planModelFavoriteToggle,
  providerSectionIsCollapsed,
  threadSettingsListItems,
} from "./thread-settings-sheet-state";

type ModelFavorite = typeof ModelFavoriteSchema.Type;

function modelOption(
  model: string,
  options: ReadonlyArray<ProviderOptionSelection> = [],
): ModelOption {
  return {
    key: `codex:${model}`,
    label: model,
    subtitle: "",
    providerKey: "codex",
    providerLabel: "Codex",
    providerDriver: "codex",
    isDefault: false,
    isLegacy: false,
    capabilities: null,
    selection: {
      instanceId: ProviderInstanceId.make("codex"),
      model,
      options,
    },
  };
}

describe("model favorites across computers", () => {
  const mac = EnvironmentId.make("mac");
  const tower = EnvironmentId.make("tower");
  const offline = EnvironmentId.make("offline");
  const macAccount = ProviderInstanceId.make("codex_personal");
  const towerAccount = ProviderInstanceId.make("codex_work");
  const otherDriver = ProviderDriverKind.make("acp");
  const macFavorite = { provider: macAccount, model: "shared-model" };
  const towerFavorite = { provider: towerAccount, model: "shared-model" };
  const option = {
    ...modelOption("shared-model"),
    key: "codex_work:shared-model",
    selection: { instanceId: towerAccount, model: "shared-model" },
  };

  function config(favorites: ReadonlyArray<ModelFavorite> | null) {
    return {
      providers: [],
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        favorites,
        providerInstances: {
          [macAccount]: { driver: ProviderDriverKind.make("codex"), enabled: true, config: {} },
          [towerAccount]: { driver: ProviderDriverKind.make("codex"), enabled: true, config: {} },
        },
      },
    };
  }

  it("promotes the saved plan when holding a star on a row showing another plan", () => {
    const first = { provider: macAccount, model: "first" };
    const other = { ...towerFavorite, model: "another" };
    const saved = [first, other, macFavorite];
    const moveModelFavorite = { from: macFavorite, to: first, shown: saved };
    expect(favoriteToFirst([option], config(saved), [])).toEqual({ moveModelFavorite });
    expect(favoriteToFirst([option], config(null), saved)).toEqual({
      moveModelFavorite,
      migrateModelPreferences: { favorites: saved },
    });
    expect(favoriteToFirst([option], config([macFavorite, first]), [])).toBeUndefined();
    expect(favoriteToFirst([option], config([first]), [])).toBeUndefined();
    expect(
      favoriteToFirst([{ ...option, providerDriver: otherDriver }], config(saved), []),
    ).toBeUndefined();
  });
  it("puts a Mac star first on Tower across instance IDs without matching another driver", () => {
    const sameIdOtherDriver = { ...option, key: "acp:shared-model", providerDriver: otherDriver };
    const options = [sameIdOtherDriver, option];
    const starred = favoriteModelOptions(
      options,
      new Map([
        [mac, config([macFavorite])],
        [tower, config([])],
      ]),
      tower,
      [],
    );

    expect(starred).toEqual([option]);
    expect(favoritesFirst(options, new Set(starred.map((model) => model.key)))).toEqual([
      option,
      sameIdOtherDriver,
    ]);
  });

  it("lists stars in the saved order, the picker's computer first, not the catalog's", () => {
    const named = (model: string, instanceId = towerAccount) => ({
      ...modelOption(model),
      key: `${instanceId}:${model}`,
      selection: { instanceId, model },
    });
    // The catalog lists by maker and account; the user dragged "c" to the front on the Mac.
    const catalog = [named("a"), named("b"), named("c"), named("c", macAccount), named("d")];
    const macOrder = ["c", "a", "d"].map((model) => ({ provider: macAccount, model }));
    const keys = (starred: ReadonlyArray<ModelOption>) => starred.map((model) => model.key);

    // On the other computer, which has no list of its own yet.
    expect(
      keys(
        favoriteModelOptions(
          catalog,
          new Map([
            [tower, config(null)],
            [mac, config(macOrder)],
          ]),
          tower,
          [],
        ),
      ),
    ).toEqual(["codex_work:c", "codex_personal:c", "codex_work:a", "codex_work:d"]);
    // Its own list leads in its own order; the Mac's other stars follow.
    expect(
      keys(
        favoriteModelOptions(
          catalog,
          new Map([
            [mac, config(macOrder)],
            [tower, config([{ provider: towerAccount, model: "b" }, ...macOrder.toReversed()])],
          ]),
          tower,
          [],
        ),
      ),
    ).toEqual(["codex_work:b", "codex_work:d", "codex_work:a", "codex_work:c", "codex_personal:c"]);
  });

  it("writes a new star only to the computer whose picker is open", () => {
    expect([
      ...planModelFavoriteToggle({
        option,
        configs: new Map([
          [mac, config([])],
          [tower, config([])],
        ]),
        pickerEnvironmentId: tower,
        connectedEnvironmentIds: new Set([mac, tower]),
        legacyFavorites: [],
      }),
    ]).toEqual([[tower, { setModelFavorites: [{ ...towerFavorite, favorite: true }] }]]);
  });

  it("removes every matching connected star and leaves offline stars alone", () => {
    expect([
      ...planModelFavoriteToggle({
        option,
        configs: new Map([
          [mac, config([macFavorite, towerFavorite])],
          [tower, config([towerFavorite])],
          [offline, config([macFavorite])],
        ]),
        pickerEnvironmentId: tower,
        connectedEnvironmentIds: new Set([mac, tower]),
        legacyFavorites: [],
      }),
    ]).toEqual([
      [tower, { setModelFavorites: [{ ...towerFavorite, favorite: false }] }],
      [
        mac,
        {
          setModelFavorites: [macFavorite, towerFavorite].map((favorite) => ({
            ...favorite,
            favorite: false,
          })),
        },
      ],
    ]);
  });
});

describe("thread settings sheet state", () => {
  const catalogItems = [
    { kind: "provider", key: "provider:openai" },
    { kind: "model", key: "model:gpt-next" },
    { kind: "provider", key: "provider:anthropic" },
    { kind: "model", key: "model:claude-next" },
    { kind: "studio", key: "studio" },
    { kind: "modelManager", key: "modelManager" },
  ];

  it("puts current model options before the entire catalog when browsing", () => {
    expect(threadSettingsListItems(catalogItems, "")).toEqual([
      { kind: "options", key: "options" },
      ...catalogItems,
      { kind: "catalogSettings", key: "catalogSettings" },
    ]);
  });

  it("leads with results and hides current model options during a search", () => {
    const results = catalogItems.slice(0, 2);

    expect(threadSettingsListItems(results, "gpt")).toEqual([
      ...results,
      { kind: "catalogSettings", key: "catalogSettings" },
    ]);
  });

  it("keeps current model options accessible when no catalog models are available", () => {
    expect(threadSettingsListItems([{ kind: "empty", key: "empty" }], "   ")).toEqual([
      { kind: "options", key: "options" },
      { kind: "empty", key: "empty" },
      { kind: "catalogSettings", key: "catalogSettings" },
    ]);
  });

  it("keeps favorites in catalog order ahead of other models", () => {
    const models = [
      modelOption("first"),
      modelOption("second"),
      modelOption("third"),
      modelOption("fourth"),
    ];
    const favorites = new Set([models[2]!.key, models[0]!.key]);

    expect(favoritesFirst(models, favorites).map((model) => model.selection.model)).toEqual([
      "first",
      "third",
      "second",
      "fourth",
    ]);
    expect(models.map((model) => model.selection.model)).toEqual([
      "first",
      "second",
      "third",
      "fourth",
    ]);
  });

  it("orders favorite rows by the saved stars even when a row displays another route", () => {
    const gpt = modelOption("gpt-next");
    const claude = modelOption("claude-next");
    const claudeAlternate = { ...claude, key: "claudeAgent_max2:claude-next" };
    const rows = [{ option: gpt }, { option: claude, routes: [claudeAlternate] }];

    expect(orderFavoriteRows(rows, new Set([claudeAlternate.key, gpt.key]))).toEqual([
      rows[1],
      rows[0],
    ]);
    expect(orderFavoriteRows(rows, new Set([gpt.key, claudeAlternate.key]))).toEqual(rows);
  });

  it("matches visible model and provider terms", () => {
    const model = modelOption("gpt-next");

    expect(modelMatchesCatalogQuery({ model, providerLabel: "Codex", query: "NEXT" })).toBe(true);
    expect(modelMatchesCatalogQuery({ model, providerLabel: "Codex", query: "codex" })).toBe(true);
    expect(modelMatchesCatalogQuery({ model, providerLabel: "Codex", query: "claude" })).toBe(
      false,
    );
  });

  it("matches every typed word across name, id and maker, ignoring separators", () => {
    const model = {
      ...modelOption("opencode/inkling-2-small-free"),
      label: "Inkling 2 Small Free",
    };
    const label = "Thinking Machines OpenCode Zen";
    const matches = (query: string) =>
      modelMatchesCatalogQuery({ model, providerLabel: label, query });

    expect(matches("inkling 2 small")).toBe(true);
    expect(matches("small inkling")).toBe(true);
    expect(matches("thinking machines")).toBe(true);
    expect(matches("inkling2")).toBe(true);
    expect(matches("inkling 3")).toBe(false);
  });

  it("finds a listed model from its pasted OpenRouter page", () => {
    const model = modelOption("openrouter/tencent/hy4");

    expect(
      modelMatchesCatalogQuery({
        model,
        providerLabel: "OpenCode",
        query: "https://openrouter.ai/tencent/hy4",
      }),
    ).toBe(true);
    expect(
      modelMatchesCatalogQuery({
        model: modelOption("gpt-next"),
        providerLabel: "OpenCode",
        query: "https://openrouter.ai/tencent/hy4",
      }),
    ).toBe(false);
  });

  it("treats whitespace-only catalog searches as empty", () => {
    expect(
      modelMatchesCatalogQuery({
        model: modelOption("gpt-next"),
        providerLabel: "Codex",
        query: "   ",
      }),
    ).toBe(true);
  });

  it("matches the upstream provider's display name", () => {
    const model = {
      ...modelOption("opencode/claude-fable-5"),
      label: "Claude Fable 5",
      subtitle: "OpenCode Zen",
    };

    expect(modelMatchesCatalogQuery({ model, providerLabel: "OpenCode", query: " ZEN " })).toBe(
      true,
    );
    expect(modelMatchesCatalogQuery({ model, providerLabel: "OpenCode", query: "copilot" })).toBe(
      false,
    );
  });

  it("clears staging when the applied model is pressed", () => {
    expect(
      pendingModelAfterPress({
        current: modelOption("gpt-next"),
        pressed: modelOption("gpt-current"),
        pressedIsApplied: true,
      }),
    ).toBeNull();
  });

  it("preserves staged options when the highlighted model is pressed again", () => {
    const pending = modelOption("gpt-next", [{ id: "effort", value: "high" }]);

    expect(
      pendingModelAfterPress({
        current: pending,
        pressed: modelOption("gpt-next"),
        pressedIsApplied: false,
      }),
    ).toBe(pending);
  });

  it("stages a different model", () => {
    const pressed = modelOption("gpt-other");

    expect(
      pendingModelAfterPress({
        current: modelOption("gpt-next"),
        pressed,
        pressedIsApplied: false,
      }),
    ).toBe(pressed);
  });

  it("cannot select a hidden model exposed only for visibility management", () => {
    const pending = modelOption("gpt-next");
    expect(
      canCommitPendingModel(pending, [
        { providerKey: "codex", providerLabel: "Codex", models: [{ ...pending, isHidden: true }] },
      ]),
    ).toBe(false);
  });

  it("cannot save a staged model after sign-out removes it from the catalog", () => {
    const pending = modelOption("gemini-native");
    const group = { providerKey: "codex", providerLabel: "Codex", models: [pending] };

    expect(canCommitPendingModel(pending, [group])).toBe(true);
    expect(canCommitPendingModel(pending, [])).toBe(false);
    expect(
      canCommitPendingModel(pending, [
        {
          ...group,
          models: [{ ...pending, isUnavailable: true }],
        },
      ]),
    ).toBe(false);
  });
});

describe("provider disclosure", () => {
  it("keeps a default-collapsed section closed until expanded", () => {
    expect(
      providerSectionIsCollapsed({
        defaultExpanded: false,
        hasExpansionOverride: false,
        isNarrowed: false,
      }),
    ).toBe(true);
    expect(
      providerSectionIsCollapsed({
        defaultExpanded: false,
        hasExpansionOverride: true,
        isNarrowed: false,
      }),
    ).toBe(false);
  });

  it("opens matching results while searching, then respects the disclosure choice", () => {
    expect(
      providerSectionIsCollapsed({
        defaultExpanded: false,
        hasExpansionOverride: false,
        isNarrowed: true,
      }),
    ).toBe(false);
    expect(
      providerSectionIsCollapsed({
        defaultExpanded: true,
        hasExpansionOverride: true,
        isNarrowed: false,
      }),
    ).toBe(true);
  });
});
