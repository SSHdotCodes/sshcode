import {
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS, type ClientSettings } from "@t3tools/contracts/settings";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const persistenceMocks = vi.hoisted(() => ({
  getClientSettings: vi.fn<() => Promise<ClientSettings | null>>(),
  setClientSettings: vi.fn<(settings: ClientSettings) => Promise<void>>(),
}));

vi.mock("~/localApi", () => ({
  ensureLocalApi: () => ({ persistence: persistenceMocks }),
}));

const toasts = vi.hoisted(() => ({ add: vi.fn(), close: vi.fn() }));
vi.mock("~/components/ui/toast", () => ({ toastManager: toasts }));

import { connectWindows, receiveWindowMessage } from "~/chatWindow/windowMessages";
import {
  __resetClientSettingsPersistenceForTests,
  __setClientSettingsForTests,
  ensureClientSettingsHydrated,
  getClientSettings,
  mergeEnvironmentSettings,
  persistClientSettingsPatch,
  persistClientSettingsUpdate,
  saveProjectGroupingOverride,
  prepareModelPreferencesPatch,
  resolveEnvironmentIdentificationMode,
} from "./useSettings";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";

beforeEach(() => {
  persistenceMocks.getClientSettings.mockReset().mockResolvedValue(null);
  persistenceMocks.setClientSettings.mockReset().mockResolvedValue(undefined);
  toasts.add.mockReset();
  toasts.close.mockReset();
  __resetClientSettingsPersistenceForTests();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("the app's other windows", () => {
  it("keeps another project's grouping when a stale window saves or clears its own", async () => {
    let disk: ClientSettings = DEFAULT_CLIENT_SETTINGS;
    persistenceMocks.getClientSettings.mockImplementation(async () => disk);
    persistenceMocks.setClientSettings.mockImplementation(async (settings) => {
      disk = settings;
    });
    await ensureClientSettingsHydrated();
    vi.stubGlobal("window", { navigator: {} });
    try {
      disk = { ...disk, sidebarProjectGroupingOverrides: { first: "separate" } };
      await saveProjectGroupingOverride("second", "repository_path");
      expect(disk.sidebarProjectGroupingOverrides).toEqual({
        first: "separate",
        second: "repository_path",
      });
      disk = {
        ...disk,
        sidebarProjectGroupingOverrides: { first: "repository", second: "repository_path" },
      };
      await saveProjectGroupingOverride("second", "inherit");
      expect(disk.sidebarProjectGroupingOverrides).toEqual({ first: "repository" });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each([
    { enabled: false, save: "patch" },
    { enabled: false, save: "update" },
    { enabled: true, save: "patch" },
    { enabled: true, save: "update" },
  ])(
    "keeps privacy $enabled when another window uses $save before hearing the change",
    async ({ enabled, save }) => {
      let disk = { ...DEFAULT_CLIENT_SETTINGS, screenRecordingPrivacy: !enabled };
      persistenceMocks.getClientSettings.mockImplementation(async () => disk);
      persistenceMocks.setClientSettings.mockImplementation(async (settings) => {
        disk = settings;
      });
      await ensureClientSettingsHydrated();
      vi.resetModules();
      const other = await import("./useSettings");
      await other.ensureClientSettingsHydrated();
      vi.stubGlobal("window", { navigator: {} });
      try {
        await persistClientSettingsPatch({ screenRecordingPrivacy: enabled });
        expect(other.getClientSettings().screenRecordingPrivacy).toBe(!enabled);
        if (save === "patch") await other.persistClientSettingsPatch({ wordWrap: false });
        else
          await other.persistClientSettingsUpdate((settings) => ({ ...settings, wordWrap: false }));
        expect(disk).toMatchObject({ screenRecordingPrivacy: enabled, wordWrap: false });
        expect(other.getClientSettings().screenRecordingPrivacy).toBe(enabled);
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );

  it.each([
    { when: "during our write", initial: false, enabled: true },
    { when: "during our write with a stale copy", initial: true, enabled: true },
    { when: "during our write", initial: true, enabled: false },
    { when: "before a later switch off", initial: false, enabled: false },
  ])(
    "keeps privacy $enabled when the other window saves $when",
    async ({ when, initial, enabled }) => {
      let disk = { ...DEFAULT_CLIENT_SETTINGS, screenRecordingPrivacy: initial };
      persistenceMocks.getClientSettings.mockImplementation(async () => disk);
      persistenceMocks.setClientSettings.mockImplementation(async (settings) => {
        disk = settings;
      });
      await ensureClientSettingsHydrated();
      vi.resetModules();
      const other = await import("./useSettings");
      const messages = await import("~/chatWindow/windowMessages");
      await other.ensureClientSettingsHydrated();
      let deliver = true;
      vi.stubGlobal(
        "BroadcastChannel",
        class extends EventTarget {
          postMessage(message: Parameters<typeof receiveWindowMessage>[0]) {
            if (deliver) receiveWindowMessage(message);
          }
        },
      );
      vi.stubGlobal("window", { navigator: {} });
      try {
        messages.connectWindows();
        const setPrivacy = (value: boolean) =>
          other.persistClientSettingsPatch({ screenRecordingPrivacy: value });
        if (when === "before a later switch off") {
          await setPrivacy(true);
          expect(getClientSettings().screenRecordingPrivacy).toBe(true);
          deliver = false;
          await setPrivacy(false);
        } else {
          if (when === "during our write with a stale copy") {
            deliver = false;
            await setPrivacy(false);
            deliver = true;
          }
          persistenceMocks.setClientSettings.mockImplementationOnce(async (settings) => {
            await setPrivacy(enabled);
            disk = settings;
          });
        }
        await persistClientSettingsPatch({ wordWrap: false });
        expect(disk.screenRecordingPrivacy).toBe(enabled);
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );

  it.each([true, false])(
    "keeps locked privacy %s through an older message during the save",
    async (enabled) => {
      let disk = { ...DEFAULT_CLIENT_SETTINGS, screenRecordingPrivacy: enabled };
      persistenceMocks.getClientSettings.mockImplementation(async () => disk);
      persistenceMocks.setClientSettings.mockImplementation(async (settings) => {
        disk = settings;
      });
      await ensureClientSettingsHydrated();
      const locks = { request: (_name: string, work: () => Promise<void>) => work() };
      vi.stubGlobal("window", { navigator: { locks } });
      try {
        persistenceMocks.setClientSettings.mockImplementationOnce(async (settings) => {
          receiveWindowMessage({
            type: "settings",
            patch: { screenRecordingPrivacy: !enabled },
            privacySaved: true,
          });
          disk = settings;
        });
        await persistClientSettingsPatch({ wordWrap: false });
        expect(disk).toMatchObject({ screenRecordingPrivacy: enabled, wordWrap: false });
        expect(getClientSettings().screenRecordingPrivacy).toBe(enabled);
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );

  it.each(["before a save", "during an update", "during a patch", "after a failed save"])(
    "keeps names hidden when the other window turns privacy on %s",
    async (when) => {
      await ensureClientSettingsHydrated();
      vi.stubGlobal("window", { navigator: {} });
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      // The other window broadcasts immediately, but its own disk write failed.
      persistenceMocks.getClientSettings.mockResolvedValue(DEFAULT_CLIENT_SETTINGS);
      const hide = () =>
        receiveWindowMessage({ type: "settings", patch: { screenRecordingPrivacy: true } });
      try {
        if (when === "during an update" || when === "during a patch") {
          persistenceMocks.setClientSettings.mockImplementationOnce(async () => hide());
          if (when === "during a patch") {
            await persistClientSettingsPatch({ screenRecordingPrivacy: false });
            expect(persistenceMocks.setClientSettings).toHaveBeenLastCalledWith(
              expect.objectContaining({ screenRecordingPrivacy: true }),
            );
          }
        } else {
          if (when === "after a failed save") {
            persistenceMocks.setClientSettings.mockRejectedValueOnce(new Error("disk full"));
            await persistClientSettingsPatch({ screenRecordingPrivacy: false });
          }
          hide();
          expect(getClientSettings().screenRecordingPrivacy).toBe(true);
          await persistClientSettingsPatch({ wordWrap: false });
          expect(getClientSettings().screenRecordingPrivacy).toBe(true);
        }
        const saved = await persistClientSettingsUpdate((current) => ({
          ...current,
          fontSizeCode: 15,
        }));
        expect(saved.screenRecordingPrivacy).toBe(true);
        expect(getClientSettings().screenRecordingPrivacy).toBe(true);
        expect(persistenceMocks.setClientSettings).toHaveBeenLastCalledWith(saved);

        persistenceMocks.getClientSettings.mockResolvedValue(saved);
        await persistClientSettingsPatch({ screenRecordingPrivacy: false });
        expect(getClientSettings().screenRecordingPrivacy).toBe(false);
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );

  it("keeps a request to hide names through a failed first read", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    persistenceMocks.getClientSettings.mockRejectedValueOnce(new Error("read failed"));
    receiveWindowMessage({ type: "settings", patch: { screenRecordingPrivacy: true } });
    await expect(ensureClientSettingsHydrated()).rejects.toThrow("read failed");
    persistenceMocks.getClientSettings.mockResolvedValue(DEFAULT_CLIENT_SETTINGS);
    await ensureClientSettingsHydrated();
    expect(getClientSettings().screenRecordingPrivacy).toBe(true);
  });

  it("registers a profile against the latest saved list and retries a failed switch", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const first = { id: "first", name: "First", kind: "persistent" as const };
    const second = { id: "second", name: "Second", kind: "persistent" as const };
    await ensureClientSettingsHydrated();
    persistenceMocks.setClientSettings.mockRejectedValueOnce(new Error("disk full"));
    await persistClientSettingsPatch({ wordWrap: false });
    persistenceMocks.getClientSettings.mockResolvedValue({
      ...DEFAULT_CLIENT_SETTINGS,
      browserProfiles: [first],
    });
    vi.stubGlobal("window", { navigator: {} });
    try {
      const saved = await persistClientSettingsUpdate((current) => ({
        ...current,
        browserProfiles: [...current.browserProfiles, second],
      }));
      expect(saved.browserProfiles).toEqual([first, second]);
      expect(saved.wordWrap).toBe(false);
      expect(persistenceMocks.setClientSettings).toHaveBeenLastCalledWith(saved);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("get each change at once and save nothing themselves", async () => {
    await ensureClientSettingsHydrated();
    receiveWindowMessage({ type: "settings", patch: { fontSizeInterface: 18 } });
    await vi.waitFor(() => expect(getClientSettings().fontSizeInterface).toBe(18));
    expect(persistenceMocks.setClientSettings).not.toHaveBeenCalled();

    // A later change here keeps the other window's, instead of saving over it.
    persistClientSettingsPatch({ wordWrap: false });
    await vi.waitFor(() => expect(persistenceMocks.setClientSettings).toHaveBeenCalledOnce());
    expect(persistenceMocks.setClientSettings.mock.calls[0]![0]).toMatchObject({
      fontSizeInterface: 18,
      wordWrap: false,
    });
  });

  it("are told what changed, not everything this window has", async () => {
    const posted: Array<unknown> = [];
    vi.stubGlobal(
      "BroadcastChannel",
      class extends EventTarget {
        postMessage(message: unknown) {
          posted.push(message);
        }
      },
    );
    connectWindows();
    vi.unstubAllGlobals();
    await ensureClientSettingsHydrated();
    persistClientSettingsPatch({ wordWrap: false });
    await persistClientSettingsUpdate((current) => ({ ...current, fontSizeCode: 15 }));
    expect(posted).toEqual([
      { type: "settings", patch: { wordWrap: false } },
      { type: "settings", patch: { fontSizeCode: 15 } },
    ]);
  });
});

describe("client settings hydration", () => {
  const savedSettings = {
    ...DEFAULT_CLIENT_SETTINGS,
    timestampFormat: "12-hour" as const,
    favorites: [{ provider: ProviderInstanceId.make("codex_work"), model: "gpt-5.6" }],
  };
  const onboardingCompletedAt = "2026-09-05T12:00:00.000Z";
  const complete = (current: ClientSettings) => ({ ...current, onboardingCompletedAt });

  it("waits for saved model preferences before applying the first server edit", async () => {
    const provider = ProviderInstanceId.make("codex_work");
    let finishRead!: (settings: ClientSettings) => void;
    persistenceMocks.getClientSettings.mockReturnValueOnce(
      new Promise((resolve) => {
        finishRead = resolve;
      }),
    );
    const patch = prepareModelPreferencesPatch(DEFAULT_SERVER_SETTINGS, {
      setModelFavorites: [{ provider, model: "new", favorite: true }],
      setModelsHidden: [{ provider, model: "new", hidden: true }],
    });
    expect(getClientSettings()).toBe(DEFAULT_CLIENT_SETTINGS);
    finishRead({
      ...savedSettings,
      providerModelPreferences: {
        [provider]: { hiddenModels: ["saved-hidden"], modelOrder: ["saved-order"] },
      },
    });
    const edited = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, await patch);
    expect(edited.favorites).toEqual([...savedSettings.favorites, { provider, model: "new" }]);
    expect(edited.providerModelPreferences?.[provider]).toEqual({
      hiddenModels: ["saved-hidden", "new"],
      modelOrder: ["saved-order"],
    });
  });

  it("does not prepare a model preference write after a failed legacy read", async () => {
    const failure = new Error("storage unavailable");
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    persistenceMocks.getClientSettings.mockRejectedValueOnce(failure);
    await expect(
      prepareModelPreferencesPatch(DEFAULT_SERVER_SETTINGS, {
        setProviderModelOrder: { provider: ProviderInstanceId.make("codex_work"), modelOrder: [] },
      }),
    ).rejects.toBe(failure);
  });

  it("rejects completion after a failed read and preserves saved preferences on retry", async () => {
    const failure = new Error("storage unavailable");
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    persistenceMocks.getClientSettings
      .mockRejectedValueOnce(failure)
      .mockResolvedValue(savedSettings);

    await expect(persistClientSettingsUpdate(complete)).rejects.toBe(failure);
    expect(persistenceMocks.setClientSettings).not.toHaveBeenCalled();
    expect(getClientSettings()).toBe(DEFAULT_CLIENT_SETTINGS);

    const completedSettings = { ...savedSettings, onboardingCompletedAt };
    await expect(persistClientSettingsUpdate(complete)).resolves.toEqual(completedSettings);
    expect(persistenceMocks.setClientSettings).toHaveBeenCalledExactlyOnceWith(completedSettings);
    expect(persistenceMocks.getClientSettings).toHaveBeenCalledTimes(2);
  });

  it("uses defaults only after storage confirms no saved settings exist", async () => {
    const completedSettings = { ...DEFAULT_CLIENT_SETTINGS, onboardingCompletedAt };

    await expect(persistClientSettingsUpdate(complete)).resolves.toEqual(completedSettings);
    expect(persistenceMocks.getClientSettings).toHaveBeenCalledOnce();
    expect(persistenceMocks.setClientSettings).toHaveBeenCalledExactlyOnceWith(completedSettings);
  });

  it("holds patches until a pending read supplies the saved preferences", async () => {
    let finishRead!: (settings: ClientSettings) => void;
    persistenceMocks.getClientSettings.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishRead = resolve;
        }),
    );
    const persisted = new Promise<ClientSettings>((resolve) => {
      persistenceMocks.setClientSettings.mockImplementationOnce(async (settings) => {
        resolve(settings);
      });
    });

    const hydration = ensureClientSettingsHydrated();
    persistClientSettingsPatch({ wordWrap: false });
    expect(getClientSettings()).toBe(DEFAULT_CLIENT_SETTINGS);
    expect(persistenceMocks.setClientSettings).not.toHaveBeenCalled();

    finishRead(savedSettings);
    await hydration;
    await expect(persisted).resolves.toEqual({ ...savedSettings, wordWrap: false });
    expect(persistenceMocks.getClientSettings).toHaveBeenCalledOnce();
  });

  it("handles failed patch reads without writing and retries with the saved preferences", async () => {
    const failure = new Error("storage unavailable");
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    persistenceMocks.getClientSettings.mockRejectedValue(failure);

    const hydration = ensureClientSettingsHydrated();
    persistClientSettingsPatch({ wordWrap: false });
    await expect(hydration).rejects.toBe(failure);
    expect(persistenceMocks.setClientSettings).not.toHaveBeenCalled();

    persistenceMocks.getClientSettings.mockResolvedValue(savedSettings);
    const persisted = new Promise<ClientSettings>((resolve) => {
      persistenceMocks.setClientSettings.mockImplementationOnce(async (settings) => {
        resolve(settings);
      });
    });
    persistClientSettingsPatch({ wordWrap: false });

    await expect(persisted).resolves.toEqual({ ...savedSettings, wordWrap: false });
  });

  it("preserves patch order across hydration and a blocked completion write", async () => {
    let finishRead!: (settings: ClientSettings) => void;
    const read = new Promise<ClientSettings>((resolve) => {
      finishRead = resolve;
    });
    persistenceMocks.getClientSettings.mockReturnValue(read);
    let finishCompletionWrite!: () => void;
    const blockedWrite = new Promise<void>((resolve) => {
      finishCompletionWrite = resolve;
    });
    let signalCompletionWrite!: () => void;
    const completionWriteStarted = new Promise<void>((resolve) => {
      signalCompletionWrite = resolve;
    });
    let durableSettings: ClientSettings = savedSettings;
    const persist = vi
      .fn<(settings: ClientSettings) => Promise<void>>()
      .mockImplementationOnce(async (settings) => {
        signalCompletionWrite();
        await blockedWrite;
        durableSettings = settings;
      })
      .mockImplementation(async (settings) => {
        durableSettings = settings;
      });

    const completion = persistClientSettingsUpdate(complete, persist);
    persistClientSettingsPatch({ wordWrap: false }, persist);
    finishRead(savedSettings);
    await completionWriteStarted;
    persistClientSettingsPatch({ wordWrap: true }, persist);
    const finalWrite = persistClientSettingsUpdate((current) => current, persist);

    finishCompletionWrite();
    await completion;
    await finalWrite;

    const expected = { ...savedSettings, onboardingCompletedAt, wordWrap: true };
    expect(getClientSettings()).toEqual(expected);
    expect(durableSettings).toEqual(expected);
  });
});

describe("persistClientSettingsPatch", () => {
  it("waits for settings writes in request order", async () => {
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    let finishFirst!: () => void;
    let markFirstStarted!: () => void;
    const firstStarted = new Promise<void>((resolve) => {
      markFirstStarted = resolve;
    });
    persistenceMocks.setClientSettings.mockImplementationOnce(() => {
      markFirstStarted();
      return new Promise<void>((resolve) => {
        finishFirst = resolve;
      });
    });

    const firstSettings = { ...DEFAULT_CLIENT_SETTINGS, snapShotFlash: false };
    const secondSettings = { ...firstSettings, snapShotPlaySound: false };
    const first = persistClientSettingsPatch({ snapShotFlash: false });
    await firstStarted;
    const second = persistClientSettingsPatch({ snapShotPlaySound: false });

    expect(persistenceMocks.setClientSettings).toHaveBeenCalledTimes(1);
    expect(getClientSettings()).toEqual(secondSettings);
    finishFirst();
    await Promise.all([first, second]);

    expect(persistenceMocks.setClientSettings).toHaveBeenNthCalledWith(1, firstSettings);
    expect(persistenceMocks.setClientSettings).toHaveBeenNthCalledWith(2, secondSettings);
  });
});

describe("a setting this device cannot store", () => {
  it("says so once, and takes the notice back when a later save stores everything", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    persistenceMocks.setClientSettings
      .mockRejectedValueOnce(new Error("ENOSPC"))
      .mockRejectedValueOnce(new Error("ENOSPC"));

    await persistClientSettingsPatch({ wordWrap: false });
    await persistClientSettingsPatch({ glassOpacity: 60 });
    expect(toasts.add).toHaveBeenCalledTimes(2);
    expect(new Set(toasts.add.mock.calls.map(([toast]) => toast.id)).size).toBe(1);
    expect(toasts.add.mock.calls[0]![0]).toMatchObject({
      type: "error",
      title: "Setting not saved",
      description: expect.stringContaining("lost when SSHCode restarts"),
    });
    expect(toasts.close).not.toHaveBeenCalled();

    await persistClientSettingsPatch({ diffLayout: "split" });
    expect(persistenceMocks.setClientSettings).toHaveBeenLastCalledWith({
      ...DEFAULT_CLIENT_SETTINGS,
      wordWrap: false,
      glassOpacity: 60,
      diffLayout: "split",
    });
    expect(toasts.close).toHaveBeenCalledExactlyOnceWith(toasts.add.mock.calls[0]![0].id);
  });

  it("says that nothing changed when the saved settings cannot be read", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    persistenceMocks.getClientSettings.mockRejectedValue(new Error("EIO"));
    await persistClientSettingsPatch({ wordWrap: false });
    expect(getClientSettings()).toBe(DEFAULT_CLIENT_SETTINGS);
    expect(toasts.add).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ description: expect.stringContaining("nothing was changed") }),
    );
  });
});

describe("persistClientSettingsUpdate", () => {
  it("publishes the update only after persistence succeeds", async () => {
    let finishPersistence!: () => void;
    const persistence = new Promise<void>((resolve) => {
      finishPersistence = resolve;
    });
    const setClientSettings = vi.fn(() => persistence);
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);

    const pending = persistClientSettingsUpdate(
      (current) => ({
        ...current,
        timestampFormat: "12-hour",
      }),
      setClientSettings,
    );

    expect(getClientSettings().timestampFormat).toBe(DEFAULT_CLIENT_SETTINGS.timestampFormat);
    finishPersistence();
    await expect(pending).resolves.toMatchObject({ timestampFormat: "12-hour" });
    expect(getClientSettings().timestampFormat).toBe("12-hour");
  });

  it("keeps the current snapshot and propagates persistence failure", async () => {
    const failure = new Error("disk full");
    const setClientSettings = vi.fn().mockRejectedValue(failure);
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);

    await expect(
      persistClientSettingsUpdate(
        (current) => ({ ...current, timestampFormat: "12-hour" }),
        setClientSettings,
      ),
    ).rejects.toBe(failure);
    expect(getClientSettings()).toBe(DEFAULT_CLIENT_SETTINGS);
  });

  it("preserves an optimistic write made while an awaited update persists", async () => {
    let finishFirstPersistence!: () => void;
    let durableSettings = DEFAULT_CLIENT_SETTINGS;
    const firstPersistence = new Promise<void>((resolve) => {
      finishFirstPersistence = resolve;
    });
    const persist = vi
      .fn<(settings: typeof DEFAULT_CLIENT_SETTINGS) => Promise<void>>()
      .mockImplementationOnce((settings) =>
        firstPersistence.then(() => {
          durableSettings = settings;
        }),
      )
      .mockImplementation(async (settings) => {
        durableSettings = settings;
      });
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    const importedProfile = { id: "profile-import", name: "Imported", kind: "persistent" as const };

    const pending = persistClientSettingsUpdate(
      (current) => ({
        ...current,
        browserProfiles: [...current.browserProfiles, importedProfile],
      }),
      persist,
    );
    await Promise.resolve();
    const patch = persistClientSettingsPatch({ wordWrap: false }, persist);
    finishFirstPersistence();
    await Promise.all([pending, patch]);

    expect(persist).toHaveBeenCalledTimes(3);
    expect(persist.mock.calls[1]?.[0]).toMatchObject({
      wordWrap: false,
    });
    expect(persist.mock.calls[1]?.[0].browserProfiles).toContainEqual(importedProfile);
    expect(durableSettings.wordWrap).toBe(false);
    expect(durableSettings.browserProfiles).toContainEqual(importedProfile);
    expect(getClientSettings().wordWrap).toBe(false);
    expect(getClientSettings().browserProfiles).toContainEqual(importedProfile);
  });

  it("orders an awaited update after an older optimistic write", async () => {
    let finishOldWrite!: () => void;
    let durableSettings = DEFAULT_CLIENT_SETTINGS;
    const oldWrite = new Promise<void>((resolve) => {
      finishOldWrite = resolve;
    });
    const persist = vi
      .fn<(settings: typeof DEFAULT_CLIENT_SETTINGS) => Promise<void>>()
      .mockImplementationOnce((settings) =>
        oldWrite.then(() => {
          durableSettings = settings;
        }),
      )
      .mockImplementation(async (settings) => {
        durableSettings = settings;
      });
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);

    void persistClientSettingsPatch({ wordWrap: false }, persist);
    const importedProfile = { id: "profile-import", name: "Imported", kind: "persistent" as const };
    const registration = persistClientSettingsUpdate(
      (current) => ({
        ...current,
        browserProfiles: [...current.browserProfiles, importedProfile],
      }),
      persist,
    );
    await Promise.resolve();
    expect(persist).toHaveBeenCalledTimes(1);

    finishOldWrite();
    await registration;

    expect(persist).toHaveBeenCalledTimes(2);
    expect(durableSettings.wordWrap).toBe(false);
    expect(durableSettings.browserProfiles).toContainEqual(importedProfile);
  });

  it("continues the queue after a rejected write", async () => {
    const failure = new Error("disk full");
    const persist = vi
      .fn<(settings: typeof DEFAULT_CLIENT_SETTINGS) => Promise<void>>()
      .mockRejectedValueOnce(failure)
      .mockResolvedValue(undefined);
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);

    await expect(
      persistClientSettingsUpdate(
        (current) => ({ ...current, timestampFormat: "12-hour" }),
        persist,
      ),
    ).rejects.toBe(failure);
    await expect(
      persistClientSettingsUpdate((current) => ({ ...current, wordWrap: false }), persist),
    ).resolves.toMatchObject({ wordWrap: false });
  });
});

describe("resolveEnvironmentIdentificationMode", () => {
  it("keeps identification hidden until client settings hydrate", () => {
    expect(resolveEnvironmentIdentificationMode({ mode: "artwork", settingsHydrated: false })).toBe(
      "none",
    );
    expect(resolveEnvironmentIdentificationMode({ mode: "pill", settingsHydrated: true })).toBe(
      "pill",
    );
  });

  it("uses a pill instead of artwork with a palette theme", () => {
    expect(
      resolveEnvironmentIdentificationMode({
        mode: "artwork",
        settingsHydrated: true,
        paletteThemeActive: true,
      }),
    ).toBe("pill");
  });

  it("respects none with a palette theme", () => {
    expect(
      resolveEnvironmentIdentificationMode({
        mode: "none",
        settingsHydrated: true,
        paletteThemeActive: true,
      }),
    ).toBe("none");
  });

  it("keeps artwork when the palette theme opts into it", () => {
    expect(
      resolveEnvironmentIdentificationMode({
        mode: "artwork",
        settingsHydrated: true,
        paletteThemeActive: true,
        paletteThemeAllowsArtwork: true,
      }),
    ).toBe("artwork");
  });
});

describe("mergeEnvironmentSettings", () => {
  it("combines the selected environment's server settings with client preferences", () => {
    const serverSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        [ProviderInstanceId.make("codex_remote")]: {
          driver: ProviderDriverKind.make("codex"),
          enabled: true,
        },
      },
    };
    const clientSettings = {
      ...DEFAULT_CLIENT_SETTINGS,
      favorites: [
        {
          provider: ProviderInstanceId.make("codex_remote"),
          model: "gpt-5.4",
        },
      ],
    };

    const settings = mergeEnvironmentSettings(serverSettings, clientSettings);

    expect(settings.providerInstances).toBe(serverSettings.providerInstances);
    expect(settings.favorites).toBe(clientSettings.favorites);
  });

  it("keeps server settlement settings when legacy client data contains retired keys", () => {
    const serverSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      sidebarAutoSettleAfterDays: 14,
      sidebarAutoSettleOnMerge: false,
    };
    const legacyClientSettings = {
      ...DEFAULT_CLIENT_SETTINGS,
      sidebarAutoSettleAfterDays: 1,
      sidebarAutoSettleOnMerge: true,
    };

    const settings = mergeEnvironmentSettings(serverSettings, legacyClientSettings);

    expect(settings.sidebarAutoSettleAfterDays).toBe(14);
    expect(settings.sidebarAutoSettleOnMerge).toBe(false);
  });
});

describe("onboarding completion persistence", () => {
  it("keeps onboarding incomplete after a failed save and preserves preferences on retry", async () => {
    const failure = new Error("disk full");
    const persist = vi
      .fn<(settings: typeof DEFAULT_CLIENT_SETTINGS) => Promise<void>>()
      .mockRejectedValueOnce(failure)
      .mockResolvedValue(undefined);
    const existingSettings = {
      ...DEFAULT_CLIENT_SETTINGS,
      timestampFormat: "12-hour" as const,
      favorites: [
        {
          provider: ProviderInstanceId.make("codex_work"),
          model: "gpt-5.6",
        },
      ],
    };
    __setClientSettingsForTests(existingSettings);
    const onboardingCompletedAt = "2026-09-01T12:00:00.000Z";
    const complete = (current: typeof DEFAULT_CLIENT_SETTINGS) => ({
      ...current,
      onboardingCompletedAt,
    });

    await expect(persistClientSettingsUpdate(complete, persist)).rejects.toBe(failure);
    expect(getClientSettings()).toBe(existingSettings);
    expect(getClientSettings().onboardingCompletedAt).toBeNull();

    const completedSettings = { ...existingSettings, onboardingCompletedAt };
    await expect(persistClientSettingsUpdate(complete, persist)).resolves.toEqual(
      completedSettings,
    );
    expect(getClientSettings()).toEqual(completedSettings);
    expect(persist).toHaveBeenLastCalledWith(completedSettings);
  });
});

it("uses the environment's model preferences after migration, including empty lists", () => {
  const client = {
    ...DEFAULT_CLIENT_SETTINGS,
    favorites: [{ provider: ProviderInstanceId.make("codex_work"), model: "old" }],
    providerModelPreferences: { codex_work: { hiddenModels: ["old"], modelOrder: [] } },
  };
  expect(mergeEnvironmentSettings(DEFAULT_SERVER_SETTINGS, client).favorites).toEqual(
    client.favorites,
  );
  const merged = mergeEnvironmentSettings(
    { ...DEFAULT_SERVER_SETTINGS, favorites: [], providerModelPreferences: {} },
    client,
  );
  expect(merged.favorites).toEqual([]);
  expect(merged.providerModelPreferences).toEqual({});
});

it("reads the workflow switch from the destination server, even when the client still has its old opt-in", () => {
  const legacy = { ...DEFAULT_CLIENT_SETTINGS, workflowsBeta: true };
  expect(
    mergeEnvironmentSettings({ ...DEFAULT_SERVER_SETTINGS, workflowsBeta: false }, legacy)
      .workflowsBeta,
  ).toBe(false);
  expect(
    mergeEnvironmentSettings(
      { ...DEFAULT_SERVER_SETTINGS, workflowsBeta: true },
      { ...legacy, workflowsBeta: false },
    ).workflowsBeta,
  ).toBe(true);
});

describe("Auto model client preference", () => {
  it("persists and rehydrates an explicit opt-out", async () => {
    await ensureClientSettingsHydrated();
    expect(getClientSettings().autoModelEnabled).toBe(true);
    await persistClientSettingsPatch({ autoModelEnabled: false });
    expect(getClientSettings().autoModelEnabled).toBe(false);
    const saved = persistenceMocks.setClientSettings.mock.calls.at(-1)![0];
    __resetClientSettingsPersistenceForTests();
    persistenceMocks.getClientSettings.mockResolvedValueOnce(saved);
    await ensureClientSettingsHydrated();
    expect(getClientSettings().autoModelEnabled).toBe(false);
  });
});

it("keeps simultaneous edits from two windows even before they hear each other", async () => {
  // Hold the window messages. Both windows have already loaded the same settings.
  let disk = DEFAULT_CLIENT_SETTINGS;
  persistenceMocks.getClientSettings.mockImplementation(async () => disk);
  persistenceMocks.setClientSettings.mockImplementation(async (settings) => {
    disk = settings;
  });
  await ensureClientSettingsHydrated();
  vi.resetModules();
  const other = await import("./useSettings");
  await other.ensureClientSettingsHydrated();
  let pending = Promise.resolve();
  const locks = {
    request: (_name: string, work: () => Promise<void>) => (pending = pending.then(work)),
  };
  vi.stubGlobal("window", { navigator: { locks } });
  try {
    await Promise.all([
      persistClientSettingsPatch({ wordWrap: false }),
      other.persistClientSettingsPatch({ fontSizeInterface: 18 }),
    ]);
    __resetClientSettingsPersistenceForTests();
    await ensureClientSettingsHydrated();
    expect(getClientSettings()).toMatchObject({ wordWrap: false, fontSizeInterface: 18 });
  } finally {
    vi.unstubAllGlobals();
  }
});
