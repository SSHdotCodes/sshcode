import {
  DEFAULT_CLIENT_SETTINGS,
  DEFAULT_UNIFIED_SETTINGS,
  type UnifiedSettings,
} from "@t3tools/contracts";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { reactHookHarness as hooks } from "../../test/reactHookHarness";

const state = vi.hoisted(() => ({
  settings: null as UnifiedSettings | null,
  /** The settings of a second selected computer. */
  other: null as UnifiedSettings | null,
  scope: "all",
  update: vi.fn(),
  updateShared: vi.fn(),
  confirm: vi.fn(),
  setTheme: vi.fn(),
  storedTheme: "system",
}));

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  const { reactHookHarness } = await import("../../test/reactHookHarness");
  return {
    ...actual,
    useCallback: reactHookHarness.useCallback,
    useMemo: reactHookHarness.useMemo,
  };
});

vi.mock("react/compiler-runtime", async () => {
  const { reactHookHarness } = await import("../../test/reactHookHarness");
  return { c: reactHookHarness.useMemoCache };
});

vi.mock("@effect/atom-react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@effect/atom-react")>()),
  useAtomValue: () => state.settings?.chatListTabsEnabled,
}));
vi.mock("../../hooks/useSettings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../hooks/useSettings")>()),
  useUpdateEnvironmentSettings: () => state.updateShared,
  useClientSettings: () =>
    Object.fromEntries(
      Object.keys(DEFAULT_CLIENT_SETTINGS).map((key) => [
        key,
        state.settings?.[key as keyof UnifiedSettings],
      ]),
    ),
}));
vi.mock("./SettingsScopeContext", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./SettingsScopeContext")>()),
  useSettingsScope: () => ({
    scope: { kind: state.scope },
    targets: [state.settings, state.other].flatMap((settings) => (settings ? [{ settings }] : [])),
  }),
}));

vi.mock("../../hooks/useTheme", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../hooks/useTheme")>()),
  useTheme: () => ({
    theme: "system",
    followSystem: true,
    themeHalves: null,
    setTheme: state.setTheme,
    setFollowSystem: vi.fn(),
    setThemeHalf: vi.fn(),
    clearThemeHalves: vi.fn(),
  }),
  readThemePreference: () => state.storedTheme,
  readThemeHalves: () => null,
  readAppearanceModePreference: () => "system",
}));

vi.mock("./useScopedSettings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./useScopedSettings")>()),
  useUpdateScopedSettings: () => state.update,
}));

vi.mock("../../localApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../localApi")>()),
  readLocalApi: () => ({ dialogs: { confirm: state.confirm } }),
}));

import { useSettingsRestore } from "./SettingsPanels";

beforeEach(() => {
  hooks.reset();
  vi.clearAllMocks();
  state.settings = { ...DEFAULT_UNIFIED_SETTINGS };
  state.other = null;
  state.scope = "all";
  state.storedTheme = "system";
  state.setTheme.mockReturnValue(true);
  state.confirm.mockResolvedValue(true);
});

describe("restoring V2 settings", () => {
  it.each([
    ["planModeEnabled", true, "Plan mode (legacy)"],
    ["legacySidebarEnabled", true, "Sidebar (legacy)"],
    ["sidebarThreadSortOrder", "created_at", "Sort chats"],
    ["redesignEnabled", true, "New design"],
    ["casualVoice", true, "Casual voice"],
    ["fontSmoothing", false, "Font smoothing"],
  ] as const)("offers to restore %s on its own", async (key, value, label) => {
    state.settings = { ...DEFAULT_UNIFIED_SETTINGS, [key]: value };
    hooks.beginRender();
    const restore = useSettingsRestore();
    expect(restore.changedSettingLabels).toEqual([label]);
    await restore.restoreDefaults();
    expect(state.update).toHaveBeenCalledExactlyOnceWith({ [key]: DEFAULT_UNIFIED_SETTINGS[key] });
  });

  it("leaves a new theme and backdrop alone while confirming a different reset", async () => {
    state.scope = "project";
    state.settings = { ...DEFAULT_UNIFIED_SETTINGS, contextWindowMeterEnabled: true };
    hooks.beginRender();
    const restore = useSettingsRestore();
    expect(restore.changedSettingLabels).toEqual(["Context window indicator"]);
    const answer = restore.restoreDefaults();
    state.storedTheme = "dark";
    state.settings = { ...state.settings, chatBackdropEnabled: true };
    await answer;
    expect(state.setTheme).not.toHaveBeenCalled();
    expect(state.update).toHaveBeenCalledExactlyOnceWith({ contextWindowMeterEnabled: false });
  });

  it("keeps computer settings out of a device-only reset", async () => {
    state.settings = { ...DEFAULT_UNIFIED_SETTINGS, wordWrap: !DEFAULT_UNIFIED_SETTINGS.wordWrap };
    hooks.beginRender();
    await useSettingsRestore().restoreDefaults();
    expect(state.update).toHaveBeenCalledExactlyOnceWith({
      wordWrap: DEFAULT_UNIFIED_SETTINGS.wordWrap,
    });
  });

  it.each([
    ["chatBackdropEnabled", "Chat backdrop"],
    ["persistComposerContextStrip", "Composer context"],
    ["sharedPanelWidth", "Shared panel width"],
    ["autoResumeLimitedThreads", "Continue stopped chats"],
    ["snoozeLimitedThreads", "Snooze limited chats"],
  ] as const)("restores %s when it is the only changed setting", async (key, label) => {
    state.settings = { ...DEFAULT_UNIFIED_SETTINGS, [key]: true };
    hooks.beginRender();
    const restore = useSettingsRestore();

    expect(restore.changedSettingLabels).toEqual([label]);
    await restore.restoreDefaults();

    expect(state.confirm.mock.calls[0]?.[0]).toContain(label);
    expect(state.update).toHaveBeenCalledOnce();
    expect(state.update.mock.calls[0]?.[0][key]).toBe(DEFAULT_UNIFIED_SETTINGS[key]);
  });

  it("restores chat list tabs through the shared server write", async () => {
    state.settings = { ...DEFAULT_UNIFIED_SETTINGS, chatListTabsEnabled: false };
    hooks.beginRender();
    const restore = useSettingsRestore();
    expect(restore.changedSettingLabels).toEqual(["Chat list tabs"]);
    await restore.restoreDefaults();
    expect(state.updateShared).toHaveBeenCalledWith({ chatListTabsEnabled: true });
    expect(state.update.mock.calls[0]?.[0]).not.toHaveProperty("chatListTabsEnabled");
  });

  it("restores the new chat dashboard after it was turned off", async () => {
    state.settings = { ...DEFAULT_UNIFIED_SETTINGS, newChatDashboardEnabled: false };
    hooks.beginRender();
    const restore = useSettingsRestore();

    expect(restore.changedSettingLabels).toEqual(["New chat dashboard"]);
    await restore.restoreDefaults();

    expect(state.update.mock.calls[0]?.[0].newChatDashboardEnabled).toBe(true);
  });

  it("restores the sidebar peek after it was turned off", async () => {
    state.settings = { ...DEFAULT_UNIFIED_SETTINGS, sidebarPeekEnabled: false };
    hooks.beginRender();
    const restore = useSettingsRestore();

    expect(restore.changedSettingLabels).toEqual(["Sidebar peek"]);
    await restore.restoreDefaults();

    expect(state.update.mock.calls[0]?.[0].sidebarPeekEnabled).toBe(true);
  });

  it("restores the menu bar status after it was turned off", async () => {
    state.settings = { ...DEFAULT_UNIFIED_SETTINGS, menuBarStatusEnabled: false };
    hooks.beginRender();
    const restore = useSettingsRestore();

    expect(restore.changedSettingLabels).toEqual(["Menu bar status"]);
    await restore.restoreDefaults();

    expect(state.update.mock.calls[0]?.[0].menuBarStatusEnabled).toBe(true);
  });

  it("restores keeping the computer awake after it was turned off", async () => {
    state.settings = { ...DEFAULT_UNIFIED_SETTINGS, keepAwakeWhileWorking: false };
    hooks.beginRender();
    const restore = useSettingsRestore();

    expect(restore.changedSettingLabels).toEqual(["Keep awake while agents work"]);
    await restore.restoreDefaults();

    expect(state.update.mock.calls[0]?.[0].keepAwakeWhileWorking).toBe(true);
  });

  it("names a setting that only another selected computer has changed", async () => {
    state.settings = { ...DEFAULT_UNIFIED_SETTINGS, wordWrap: !DEFAULT_UNIFIED_SETTINGS.wordWrap };
    state.other = { ...DEFAULT_UNIFIED_SETTINGS, autoResumeLimitedThreads: true };
    hooks.beginRender();
    const restore = useSettingsRestore();
    // The write below reaches every selected computer, so the question must say so.
    expect(restore.changedSettingLabels).toEqual(["Word wrap", "Continue stopped chats"]);
    await restore.restoreDefaults();
    expect(state.update.mock.calls[0]?.[0].autoResumeLimitedThreads).toBe(false);
  });

  it("does not promise to reset a computer's settings while one project is picked", () => {
    state.scope = "project";
    state.settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      autoResumeLimitedThreads: true,
      wordWrap: !DEFAULT_UNIFIED_SETTINGS.wordWrap,
    };
    hooks.beginRender();
    expect(useSettingsRestore().changedSettingLabels).toEqual(["Word wrap"]);
  });

  it("does not reset settings after cancellation", async () => {
    state.settings = { ...DEFAULT_UNIFIED_SETTINGS, autoResumeLimitedThreads: true };
    state.confirm.mockResolvedValue(false);
    hooks.beginRender();

    await useSettingsRestore().restoreDefaults();

    expect(state.confirm).toHaveBeenCalledOnce();
    expect(state.update).not.toHaveBeenCalled();
  });
});
