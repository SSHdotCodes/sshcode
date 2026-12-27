// @vitest-environment jsdom
import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import { act, useSyncExternalStore, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const h = vi.hoisted(() => ({
  location: { hash: "", pathname: "/settings", state: {} },
  listeners: new Set<() => void>(),
  computer: {} as unknown,
  suggestions: true,
  routing: true,
  go: (hash: string) => {
    h.location = { ...h.location, hash };
    for (const listener of h.listeners) listener();
  },
}));

vi.mock("@tanstack/react-router", () => ({
  Link: () => null,
  useNavigate: () => navigate,
  useLocation: ({ select }: { select: (location: unknown) => unknown }) =>
    select(
      useSyncExternalStore(
        (listener) => {
          h.listeners.add(listener);
          return () => h.listeners.delete(listener);
        },
        () => h.location,
      ),
    ),
}));
const navigate = ({ hash }: { hash: string }) => h.go(hash);
vi.mock("./useScopedSettings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./useScopedSettings")>()),
  useScopedSettings: (select?: (settings: unknown) => unknown) => {
    const settings = { ...DEFAULT_UNIFIED_SETTINGS, autoModelEnabled: h.suggestions };
    return select ? select(settings) : settings;
  },
  useUpdateScopedSettings: () => vi.fn(),
  useScopedSettingsWriteAllowed: () => true,
}));
vi.mock("./SettingsScopeContext", () => {
  const environment = {
    environmentId: "mac",
    label: "Mac",
    connection: { phase: "connected" },
    serverConfig: {
      settings: DEFAULT_UNIFIED_SETTINGS,
      environment: {
        capabilities: {
          threadAutoSettlement: true,
          serverKeepAwake: true,
          get autoModelRouting() {
            return h.routing;
          },
        },
        platform: { os: "darwin" },
      },
      providers: [],
      modelFamilyRankings: true,
    },
  };
  h.computer = environment;
  return {
    useOptionalSettingsScope: () => null,
    useSettingsScope: () => ({
      scope: { kind: "all", environmentIds: ["mac"] },
      environment,
      environments: [environment],
      connectedEnvironments: [environment],
      targets: [{ environmentId: "mac", projectId: null, settings: DEFAULT_UNIFIED_SETTINGS }],
      target: { environmentId: "mac", projectId: null, settings: DEFAULT_UNIFIED_SETTINGS },
    }),
  };
});

vi.mock("../../state/environments", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/environments")>()),
  useEnvironment: () => h.computer,
  useEnvironments: () => ({ isReady: true, environments: [h.computer] }),
}));
vi.mock("./SettingsFontPreviews", () => ({
  CodeFontPreview: () => null,
  PromptFontPreview: () => null,
  TerminalFontPreview: () => null,
}));

import {
  AppearanceSettingsPanel,
  ChatsSettingsPanel,
  GeneralSettingsPanel,
} from "./SettingsPanels";
import { searchSettings, SETTINGS_SEARCH_ITEMS, type SettingsSearchItem } from "./settingsSearch";
import { FunSettingsPanel } from "./FunSettings";
import { ModelRankingsSettings } from "./ModelRankingsSettings";
import { ScheduledTasksSettings } from "./ScheduledTasksSettings";

let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
  Element.prototype.scrollIntoView = () => {};
  Element.prototype.getAnimations = () => [];
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  h.suggestions = true;
  h.routing = true;
  h.go("");
  vi.unstubAllGlobals();
});

const jump = (id: string) => act(async () => h.go(`#${id}`));

it.each<[string, () => ReactNode]>([
  ["/settings/general", GeneralSettingsPanel],
  ["/settings/chats", ChatsSettingsPanel],
  ["/settings/appearance", AppearanceSettingsPanel],
  ["/settings/fun", FunSettingsPanel],
  ["/settings/model-rankings", ModelRankingsSettings],
  ["/settings/scheduled-tasks", () => <ScheduledTasksSettings />],
])("a search result on %s lands on its row", async (path, Panel) => {
  const items: ReadonlyArray<SettingsSearchItem> = SETTINGS_SEARCH_ITEMS;
  const missed: string[] = [];
  for (const item of items.filter((entry) => entry.to === path)) {
    // Leaves out what this browser does not offer.
    if (!searchSettings(item.title).includes(item)) continue;
    await act(async () => root.render(<Panel key={item.id} />));
    await jump(item.targetId ?? item.id);
    // The row clears the target when it is reached.
    if (h.location.hash !== "") missed.push(item.id);
    await act(async () => h.go(""));
  }
  expect(missed).toEqual([]);
});

it("omits suggestion controls when the computer has no model router", async () => {
  h.routing = false;
  await act(async () => root.render(<GeneralSettingsPanel />));
  expect(document.body.textContent).toContain("New chats");
  expect(document.body.textContent).not.toContain("Suggest a better model");
  expect(document.body.textContent).not.toContain("Ask a decision model");
});

it("finds how to turn on decision models when suggestions are off", async () => {
  h.suggestions = false;
  await act(async () => root.render(<GeneralSettingsPanel />));
  const result = searchSettings("Ask a decision model")[0]!;
  await jump(result.targetId ?? result.id);
  expect(h.location.hash).toBe("");
  expect(document.activeElement?.id).toBe("auto-model");
});

it("explains which projects a new default harness will change", async () => {
  await act(async () => root.render(<GeneralSettingsPanel />));
  await jump("default-harness");
  expect(document.activeElement?.textContent).toMatch(/all projects|every project/i);
});

it("opens the advanced fonts again for a second search", async () => {
  await act(async () => root.render(<AppearanceSettingsPanel />));
  const advanced = document.querySelector<HTMLElement>("#typography [role=switch]")!;
  for (const _ of [1, 2]) {
    await jump("prompt-font");
    expect(document.getElementById("prompt-font")).not.toBeNull();
    await act(async () => advanced.click());
    expect(document.getElementById("prompt-font")).toBeNull();
  }
});
