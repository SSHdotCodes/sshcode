import {
  CLAUDE_HARNESS_THEME,
  CODEX_HARNESS_THEME,
  DEFAULT_HARNESS_THEME_SETTINGS,
  GROK_HARNESS_THEME,
  MUSE_HARNESS_THEME,
  MISTRAL_HARNESS_THEME,
  QWEN_HARNESS_THEME,
  harnessThemeDriver,
} from "@t3tools/shared/harnessThemes";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  HARNESS_THEMES_STORAGE_KEY,
  readHarnessThemeSettings,
  resolveActiveHarnessTheme,
  writeHarnessThemeSettings,
} from "./harnessThemes";
import {
  GROVE_THEME,
  getThemeColorsForMode,
  isThemeColor,
  resolveDefinitionAppearance,
  type ThemeDefinition,
} from "./themePalette";

const library: Record<string, ThemeDefinition> = { grove: GROVE_THEME };
const getThemeDefinition = (themeId: string) => library[themeId] ?? null;

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("resolveActiveHarnessTheme", () => {
  it("dresses each preset's harness in it by default", () => {
    for (const [driver, preset] of [
      ["codex", CODEX_HARNESS_THEME],
      ["claudeAgent", CLAUDE_HARNESS_THEME],
      ["grok", GROK_HARNESS_THEME],
      ["muse", MUSE_HARNESS_THEME],
      [
        harnessThemeDriver({ driver: "acpRegistry", agentId: "mistral-vibe" }),
        MISTRAL_HARNESS_THEME,
      ],
      [harnessThemeDriver({ driver: "acpRegistry", agentId: "qwen-code" }), QWEN_HARNESS_THEME],
    ] as const) {
      expect(
        resolveActiveHarnessTheme({
          driver,
          settings: DEFAULT_HARNESS_THEME_SETTINGS,
          getThemeDefinition,
        }),
      ).toEqual({ key: `preset:${preset.id}`, definition: preset.theme, preset });
    }
  });

  it("keeps the user's theme without a focused chat, for other harnesses, or when off", () => {
    const resolve = (driver: string | null, enabled = true) =>
      resolveActiveHarnessTheme({
        driver,
        settings: { ...DEFAULT_HARNESS_THEME_SETTINGS, enabled },
        getThemeDefinition,
      });
    expect(resolve(null)).toBeNull();
    expect(resolve("opencode")).toBeNull();
    expect(resolve("cursor")).toBeNull();
    expect(resolve(harnessThemeDriver({ driver: "acpRegistry", agentId: "kimi" }))).toBeNull();
    expect(resolve(harnessThemeDriver({ driver: "acpRegistry", agentId: "unknown" }))).toBeNull();
    expect(resolve("claudeAgent", false)).toBeNull();
  });

  it("applies a library theme chosen for a harness, and falls back when it is gone", () => {
    const settings = {
      enabled: true,
      choices: { codex: "theme:grove", grok: "theme:deleted-theme", claudeAgent: "default" },
    };
    expect(resolveActiveHarnessTheme({ driver: "codex", settings, getThemeDefinition })).toEqual({
      key: "theme:grove",
      definition: GROVE_THEME,
      preset: null,
    });
    expect(resolveActiveHarnessTheme({ driver: "grok", settings, getThemeDefinition })).toBeNull();
    expect(
      resolveActiveHarnessTheme({ driver: "claudeAgent", settings, getThemeDefinition }),
    ).toBeNull();
  });
});

describe("harness preset palettes", () => {
  it("are literal colors for every role the app paints", () => {
    for (const preset of [
      CODEX_HARNESS_THEME,
      CLAUDE_HARNESS_THEME,
      MUSE_HARNESS_THEME,
      MISTRAL_HARNESS_THEME,
      QWEN_HARNESS_THEME,
    ]) {
      for (const appearance of ["light", "dark"] as const) {
        const colors = getThemeColorsForMode(preset.theme, appearance);
        expect(colors).not.toBeNull();
        expect(Object.values(colors!).every(isThemeColor)).toBe(true);
      }
    }
  });

  it("follow the user's light/dark mode, except Grok which stays dark", () => {
    expect(resolveDefinitionAppearance(CLAUDE_HARNESS_THEME.theme, "dark")).toBe("dark");
    expect(resolveDefinitionAppearance(CODEX_HARNESS_THEME.theme, "light")).toBe("light");
    expect(resolveDefinitionAppearance(GROK_HARNESS_THEME.theme, "light")).toBe("dark");
  });
});

describe("harness theme settings storage", () => {
  function stubStorage(initial: Record<string, string> = {}) {
    const store = new Map(Object.entries(initial));
    vi.stubGlobal("window", {
      localStorage: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => store.set(key, value),
        removeItem: (key: string) => store.delete(key),
      },
    });
    return store;
  }

  it("reads the defaults when nothing is saved or the save is corrupt", () => {
    stubStorage();
    expect(readHarnessThemeSettings()).toEqual(DEFAULT_HARNESS_THEME_SETTINGS);
    stubStorage({ [HARNESS_THEMES_STORAGE_KEY]: "{not json" });
    expect(readHarnessThemeSettings()).toEqual(DEFAULT_HARNESS_THEME_SETTINGS);
  });

  it("round-trips a save", () => {
    const store = stubStorage();
    const settings = { enabled: false, choices: { codex: "theme:grove" } };
    writeHarnessThemeSettings(settings);
    expect(JSON.parse(store.get(HARNESS_THEMES_STORAGE_KEY)!)).toEqual(settings);
    expect(readHarnessThemeSettings()).toEqual(settings);
  });
});
