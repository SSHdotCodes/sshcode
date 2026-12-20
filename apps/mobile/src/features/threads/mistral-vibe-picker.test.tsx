// @vitest-environment jsdom
import { act, useLayoutEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerConfig,
  type ServerProvider,
} from "@t3tools/contracts";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

vi.mock("expo-sqlite/kv-store", () => ({
  default: { getItemSync: vi.fn(() => null), setItemSync: vi.fn() },
}));

import { buildModelOptions, groupByProvider } from "../../lib/modelOptions";
import {
  buildModelOptionMakerCatalog,
  modelOptionRoute,
  orderMakerGroupsByUse,
  routeRowOption,
} from "./modelMakerCatalog";
import {
  useThreadSettingsCatalogItems,
  type ThreadSettingsCatalogRowItem,
  type ThreadSettingsCatalogSession,
} from "./use-thread-settings-catalog-items";

const NOW = Date.parse("2026-12-17T20:00:00.000Z");
const VIBE = "acpRegistry_mistral_vibe";

// Mistral Vibe's cached model list as the phone received it: preview names, a dated copy,
// a second id per release, and one release named by its raw id.
const VIBE_MODELS = [
  { slug: "mistral-large-4-0", name: "Mistral Large 4", isCustom: false },
  { slug: "mistral-5-0-flash", name: "Mistral 5 Flash (Preview)", isCustom: false },
  { slug: "mistral-5-0-nano", name: "Mistral 5 Nano (Preview)", isCustom: false },
  { slug: "zai-glm-5-3", name: "GLM 5.3 (Mistral Hosted)", isCustom: false },
  { slug: "zai-glm-5-3-flash", name: "GLM 5.3 Flash (Mistral Hosted)", isCustom: false },
  {
    slug: "deepseek-v4-1-flash-1017",
    name: "DeepSeek V4.1 Flash (Mistral Hosted)",
    isCustom: false,
  },
  { slug: "glm-5-4", name: "GLM 5.4 (Mistral Hosted)", isCustom: false, isDefault: true },
  { slug: "glm-5-3", name: "glm-5-3", isCustom: false },
  { slug: "deepseek-v4-1-flash", name: "DeepSeek V4.1 Flash (Mistral Hosted)", isCustom: false },
  { slug: "mistral-large-4", name: "Mistral Large 4", isCustom: false },
] as const;

const vibe: ServerProvider = {
  instanceId: ProviderInstanceId.make(VIBE),
  driver: ProviderDriverKind.make("acpRegistry"),
  displayName: "Mistral Vibe",
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-12-17T19:50:00.000Z",
  models: VIBE_MODELS.map((model) => ({ ...model, capabilities: null })),
  slashCommands: [],
  skills: [],
};
const providers = [vibe];
const settings = {
  ...DEFAULT_SERVER_SETTINGS,
  providerInstances: {
    ...DEFAULT_SERVER_SETTINGS.providerInstances,
    [VIBE]: {
      driver: "acpRegistry",
      displayName: "Mistral Vibe",
      config: { agentId: "mistral-vibe" },
    },
  },
};
const options = buildModelOptions(
  { settings, providers } as unknown as ServerConfig,
  null,
  undefined,
  null,
);
const optionKey = (slug: string) => `${VIBE}:${slug}`;
// The owner's recent chats all started on Large 4, under both of its ids.
const uses = [1, 2, 3, 26].map((hours, index) => ({
  instanceId: VIBE,
  slug: index % 2 === 0 ? "mistral-large-4" : "mistral-large-4-0",
  at: NOW - hours * 3_600_000,
}));
const EVERY_MAKER = new Set(["maker:mistral", "maker:zai", "maker:deepseek"]);

let root: Root;
let latestItems: ReadonlyArray<ThreadSettingsCatalogRowItem> = [];

function Probe({ session }: { readonly session: ThreadSettingsCatalogSession }) {
  const items = useThreadSettingsCatalogItems(session);
  useLayoutEffect(() => {
    latestItems = items;
  });
  return null;
}

/** The phone sheet's catalog path: options, maker catalog, recent-use order, then list rows. */
function pickerSession(input: {
  readonly search?: string;
  readonly future?: boolean;
  readonly localFirst?: boolean;
  /** The chat's model, which the sheet passes as selected and displays as checked. */
  readonly displayed?: string;
  readonly favorites?: ReadonlyArray<string>;
}) {
  const available: ServerProvider[] = input.future
    ? [
        ...providers,
        {
          ...vibe,
          instanceId: ProviderInstanceId.make("local_vibe"),
          displayName: "Local · Mistral Vibe",
          models: [
            {
              slug: "local-vibe-mistral-5-nano-preview",
              name: "Mistral 5 Nano (Preview)",
              aliasFor: "mistral-5-nano",
              isCustom: false,
              capabilities: {
                contextWindow: 589824,
                compaction: { kind: "limit", tokens: 524288 },
              },
            },
          ],
        },
      ]
    : [...providers];
  if (input.localFirst) available.reverse();
  const availableOptions = input.future
    ? buildModelOptions(
        { settings, providers: available } as unknown as ServerConfig,
        null,
        undefined,
        null,
      )
    : options;
  const displayedOption = input.displayed
    ? availableOptions.find((option) => option.key === optionKey(input.displayed!))!
    : null;
  const catalog = buildModelOptionMakerCatalog(availableOptions, {
    providers: available,
    providerInstances: settings.providerInstances,
    selected: input.displayed ? [{ instanceId: VIBE, slug: input.displayed }] : [],
    favorites: (input.favorites ?? []).map((slug) => ({ instanceId: VIBE, slug })),
    search: input.search ?? "",
  });
  const session: ThreadSettingsCatalogSession = {
    providers: available,
    accountSession: { now: NOW, instanceId: null, balance: true, selection: null },
    makerGroups: orderMakerGroupsByUse(
      catalog.groups,
      uses,
      availableOptions.map(modelOptionRoute),
      NOW,
    ),
    providerGroups: groupByProvider(availableOptions),
    displayedOption,
    routeMemory: {},
    favoriteKeys: new Set((input.favorites ?? []).map(optionKey)),
    isApplied: (option) => option.key === displayedOption?.key,
    isDisplayed: (option) => option.key === displayedOption?.key,
    manageHidden: false,
    providerExpansionOverrides: input.displayed ? new Set() : EVERY_MAKER,
    providerFilter: null,
    searchQuery: input.search ?? "",
    showLegacy: false,
  };
  return session;
}
function pickerItems(input: Parameters<typeof pickerSession>[0]) {
  const session = pickerSession(input);
  act(() => root.render(<Probe session={session} />));
  return latestItems;
}

type ModelItem = Extract<ThreadSettingsCatalogRowItem, { kind: "model" }>;

/** The model rows under one section header, as label, staged slug and Preview tag. */
function section(items: ReadonlyArray<ThreadSettingsCatalogRowItem>, key: string) {
  const start = items.findIndex((item) => item.kind === "provider" && item.provider.key === key);
  if (start === -1) return [];
  const end = items.findIndex((item, index) => index > start && item.kind !== "model");
  return items.slice(start + 1, end === -1 ? undefined : end) as ModelItem[];
}
const rowSummary = (row: ModelItem) => [
  row.option.label,
  row.option.selection.model,
  row.option.isPreview === true,
];
const modelRows = (items: ReadonlyArray<ThreadSettingsCatalogRowItem>) =>
  items.flatMap((item) => (item.kind === "model" ? [item] : []));
const MISTRAL_ROWS = [
  ["Mistral 5 Flash", "mistral-5-0-flash", true],
  ["Mistral 5 Nano", "mistral-5-0-nano", true],
  ["Mistral Large 4", "mistral-large-4", false],
];

function expectNoRawOrRepeatedLabels(items: ReadonlyArray<ThreadSettingsCatalogRowItem>) {
  for (const key of ["maker:mistral", "maker:zai", "maker:deepseek", "@favorites-section"]) {
    const labels = section(items, key).map((row) => row.option.label);
    expect(new Set(labels).size).toBe(labels.length);
  }
  for (const row of modelRows(items)) {
    // Neither an id ("glm-5-3") nor a catalog note ("(Preview)", "(Mistral Hosted)").
    expect(row.option.label).not.toMatch(/\(|^[a-z0-9.-]+$/);
  }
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

describe("Mistral Vibe on the phone picker", () => {
  it("lists 5 Flash, 5 Nano, then Large 4 once each, even when recent chats favor Large 4", () => {
    const items = pickerItems({});
    expect(section(items, "maker:mistral").map(rowSummary)).toEqual(MISTRAL_ROWS);
    expect(
      items.find((item) => item.kind === "provider" && item.provider.key === "maker:mistral"),
    ).toMatchObject({ provider: { label: "Mistral", modelCount: 3 } });
    expect(section(items, "maker:deepseek").map(rowSummary)).toEqual([
      ["DeepSeek V4.1 Flash", "deepseek-v4-1-flash", false],
    ]);
    const glm = section(items, "maker:zai").map(rowSummary);
    expect(glm).toContainEqual(["GLM 5.4", "glm-5-4", false]);
    expect(glm.filter(([label]) => label === "GLM 5.3").length).toBeLessThanOrEqual(1);
    expectNoRawOrRepeatedLabels(items);
  });

  it("searches to one row per release, staged on its configured id", () => {
    const mistral = pickerItems({ search: "mistral" });
    expect(section(mistral, "maker:mistral").map(rowSummary)).toEqual(MISTRAL_ROWS);
    expectNoRawOrRepeatedLabels(mistral);

    const glm = pickerItems({ search: "glm 5.3" });
    expect(
      modelRows(glm)
        .filter((row) => row.option.label === "GLM 5.3")
        .map(rowSummary),
    ).toEqual([["GLM 5.3", "glm-5-3", false]]);
    expectNoRawOrRepeatedLabels(glm);

    const deepseek = pickerItems({ search: "deepseek v4.1" });
    expect(modelRows(deepseek).map(rowSummary)).toEqual([
      ["DeepSeek V4.1 Flash", "deepseek-v4-1-flash", false],
    ]);
  });

  it("shows a chat on any of a release's ids as one checked row that keeps the chat's id", () => {
    for (const [displayed, label] of [
      ["zai-glm-5-3", "GLM 5.3"],
      ["glm-5-3", "GLM 5.3"],
      ["mistral-large-4-0", "Mistral Large 4"],
      ["mistral-large-4", "Mistral Large 4"],
      ["deepseek-v4-1-flash-1017", "DeepSeek V4.1 Flash"],
    ] as const) {
      const items = pickerItems({ displayed });
      const rows = modelRows(items).filter((row) => row.option.label === label);
      expect(rows, displayed).toHaveLength(1);
      // The sheet checks a row when any of its routes is the chat's, and tapping it presses
      // this option: the chat's own id, so a tap on the checked row never switches the model.
      expect(rows[0]!.routes?.map((option) => option.key)).toContain(optionKey(displayed));
      expect(rows[0]!.option.selection).toEqual({ instanceId: VIBE, model: displayed });
      expectNoRawOrRepeatedLabels(items);
    }
  });

  it("keeps a star on a raw copy as one favorite row with its tag", () => {
    const items = pickerItems({
      favorites: ["mistral-large-4-0", "mistral-large-4", "mistral-5-0-flash"],
    });
    expect(section(items, "@favorites-section").map(rowSummary)).toEqual([
      ["Mistral Large 4", "mistral-large-4", false],
      ["Mistral 5 Flash", "mistral-5-0-flash", true],
    ]);
    expectNoRawOrRepeatedLabels(items);

    const datedOnly = pickerItems({ favorites: ["deepseek-v4-1-flash-1017"] });
    expect(section(datedOnly, "@favorites-section").map(rowSummary)).toEqual([
      ["DeepSeek V4.1 Flash", "deepseek-v4-1-flash", false],
    ]);

    const rawOnly = pickerItems({ favorites: ["mistral-large-4-0"] });
    expect(section(rawOnly, "@favorites-section").map(rowSummary)).toEqual([
      ["Mistral Large 4", "mistral-large-4", false],
    ]);
  });
});
