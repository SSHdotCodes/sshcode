// @vitest-environment jsdom
import {
  officialAcpRegistryIconUrlForAgentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import { act, Fragment, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { getAppModelOptionsForInstance } from "../../modelSelection";
import {
  applyProviderInstanceSettings,
  deriveProviderInstanceEntries,
} from "../../providerInstances";
import { ProviderModelPicker } from "./ProviderModelPicker";

vi.mock("@legendapp/list/react", () => ({
  LegendList: ({
    data,
    renderItem,
  }: {
    readonly data: readonly string[];
    readonly renderItem: (row: { item: string; index: number }) => ReactNode;
  }) => data.map((item, index) => <Fragment key={item}>{renderItem({ item, index })}</Fragment>),
}));

const vibe = ProviderInstanceId.make("acpRegistry_mistral_vibe");

// Recent chats all on Large 4, under both of its slugs: use must not lift it above 5 Flash/Nano.
const recentChats = vi.hoisted(() => ({ value: [] as unknown[] }));
vi.mock("../../state/entities", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/entities")>()),
  readThreadShells: () => recentChats.value,
}));

// Mistral Vibe's cached catalog as the owner's Mac listed it, verbatim.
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

/** The slug each collapsed row picks: the one Vibe is configured with, not the catalog copy. */
const CHOSEN = {
  "Mistral 5 Nano": "mistral-5-0-nano",
  "Mistral Large 4": "mistral-large-4",
  "GLM 5.3": "glm-5-3",
  "DeepSeek V4.1 Flash": "deepseek-v4-1-flash",
} as const;

const providers: ServerProvider[] = [
  {
    instanceId: vibe,
    driver: ProviderDriverKind.make("acpRegistry"),
    displayName: "Mistral Vibe",
    iconUrl: officialAcpRegistryIconUrlForAgentId("mistral-vibe")!,
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-12-17T00:00:00.000Z",
    models: VIBE_MODELS.map((model) => ({ ...model, capabilities: null })),
    slashCommands: [],
    skills: [],
  },
];
const settings = {
  ...DEFAULT_UNIFIED_SETTINGS,
  providerInstances: {
    ...DEFAULT_UNIFIED_SETTINGS.providerInstances,
    [vibe]: {
      driver: ProviderDriverKind.make("acpRegistry"),
      enabled: true,
      config: { agentId: "mistral-vibe" },
    },
  },
};
const entries = applyProviderInstanceSettings(
  deriveProviderInstanceEntries(providers),
  settings,
  null,
);
const modelOptionsByInstance = new Map(
  entries.map((entry) => [entry.instanceId, getAppModelOptionsForInstance(settings, entry)]),
);

let host: HTMLDivElement;
let root: Root;
const change = vi.fn();

function render(model: string) {
  act(() =>
    root.render(
      <ProviderModelPicker
        environmentId={null}
        activeInstanceId={vibe}
        model={model}
        lockedProvider={null}
        instanceEntries={entries}
        modelOptionsByInstance={modelOptionsByInstance}
        onInstanceModelChange={change}
        open
      />,
    ),
  );
}

const options = () => [...document.querySelectorAll<HTMLElement>("[role='option']")];
/** A row's model name: the name line, without its tags. */
const nameOf = (option: HTMLElement) =>
  option.querySelector<HTMLElement>(".truncate.font-medium")?.textContent ?? "";
const hasPreviewTag = (option: HTMLElement) =>
  [...option.querySelectorAll("span")].some((tag) => tag.textContent === "Preview");
const rows = () =>
  options()
    .filter((option) => nameOf(option) !== "")
    .map((option) => ({
      name: nameOf(option),
      preview: hasPreviewTag(option),
      route: option.textContent?.includes("Mistral Vibe") ?? false,
    }));
const rowsNamed = (name: string) => options().filter((option) => nameOf(option) === name);
/** The open list's text; the trigger keeps the instance's own name for the chosen model. */
const popupText = () => document.querySelector("[data-model-picker-popup]")?.textContent ?? "";

function openMaker(label: string) {
  const maker = document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
  expect(maker, label).not.toBeNull();
  act(() => maker!.click());
}

function search(query: string) {
  const input = document.querySelector<HTMLInputElement>('input[placeholder="Search models…"]')!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, query);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function pick(name: keyof typeof CHOSEN) {
  const [row] = rowsNamed(name);
  expect(row, name).toBeDefined();
  change.mockClear();
  act(() => row!.click());
  expect(change.mock.calls[0]?.slice(0, 2)).toEqual([vibe, CHOSEN[name]]);
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const now = Date.now();
  recentChats.value = ["mistral-large-4", "mistral-large-4-0", "mistral-large-4"].map(
    (model, index) => ({
      source: { createdBy: "user" },
      modelSelection: { instanceId: vibe, model },
      createdAt: new Date(now - index * 60_000).toISOString(),
    }),
  );
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  change.mockClear();
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  localStorage.clear();
  vi.unstubAllGlobals();
});

describe("Mistral Vibe's cached catalog in the picker", () => {
  it("lists 5 Flash and 5 Nano as Preview, then Large 4 once, though chats favour Large 4", () => {
    render("glm-5-4");
    openMaker("Mistral");

    expect(rows()).toEqual([
      { name: "Mistral 5 Flash", preview: true, route: true },
      { name: "Mistral 5 Nano", preview: true, route: true },
      { name: "Mistral Large 4", preview: false, route: true },
    ]);
    // The tag is read with the row, and the raw "(Preview)" label never shows.
    expect(rowsNamed("Mistral 5 Flash")[0]!.textContent).toContain("Preview");
    expect(popupText()).not.toContain("(Preview)");

    pick("Mistral Large 4");
  });

  it("keeps the Preview tag on search rows and finds each Mistral model once", () => {
    render("glm-5-4");
    // Search also lists the harness's other models below the matches; each model shows once.
    search("mistral 5");
    for (const name of ["Mistral 5 Flash", "Mistral 5 Nano"]) {
      expect(rows().filter((row) => row.name === name)).toEqual([
        { name, preview: true, route: true },
      ]);
    }

    search("mistral large");
    expect(rows()[0]).toEqual({ name: "Mistral Large 4", preview: false, route: true });
    expect(rowsNamed("Mistral Large 4")).toHaveLength(1);
    pick("Mistral Large 4");
  });

  it("collapses the hosted GLM and DeepSeek copies under readable names", () => {
    render("glm-5-4");
    openMaker("Z.ai");
    const glm = rows().map((row) => row.name);
    expect(glm.filter((name) => name === "GLM 5.4")).toHaveLength(1);
    // 5.4 may retire 5.3 from the curated list, but never as two rows.
    expect(glm.filter((name) => name === "GLM 5.3").length).toBeLessThanOrEqual(1);
    expect(rows().every((row) => !row.preview)).toBe(true);

    openMaker("DeepSeek");
    expect(rows().map((row) => row.name)).toEqual(["DeepSeek V4.1 Flash"]);
    pick("DeepSeek V4.1 Flash");

    for (const query of ["glm 5.3", "deepseek"]) {
      search(query);
      const names = rows().map((row) => row.name);
      expect(new Set(names).size, query).toBe(names.length);
    }
    expect(popupText()).not.toMatch(/Mistral Hosted|glm-5-3\b/);
  });

  it("finds GLM 5.3 once by search and picks the configured slug", () => {
    render("glm-5-4");
    search("glm 5.3");
    expect(rowsNamed("GLM 5.3")).toHaveLength(1);
    expect(rowsNamed("GLM 5.3 Flash")).toHaveLength(1);
    pick("GLM 5.3");
  });

  it("shows a selected GLM 5.3 as one readable row", () => {
    render("glm-5-3");
    openMaker("Z.ai");
    expect(rowsNamed("GLM 5.3")).toHaveLength(1);
    expect(popupText()).not.toMatch(/glm-5-3\b/);
  });
});
