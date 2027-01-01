// @vitest-environment jsdom
import { act } from "react";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { receiveWindowMessage } from "../../chatWindow/windowMessages";
import { __setClientSettingsForTests } from "../../hooks/useSettings";
import { readThemeHalvesRaw, useTheme } from "../../hooks/useTheme";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import {
  CUSTOM_THEMES_STORAGE_KEY,
  THEME_HALVES_STORAGE_KEY,
  getCustomThemes,
  installCustomTheme,
  invalidateCustomThemes,
  parseThemeFile,
  THEME_FILE_VERSION,
  updateCustomTheme,
} from "../../themePalette";
import { ThemeLibrary } from "./ThemeSettings";

vi.mock("./ThemeSearchSection", () => ({ ThemeSearchSection: () => null }));

it("keeps the selected dark palette when the library cannot save its removal", async () => {
  __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => Object.assign(new EventTarget(), { matches: false }));
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  function Library() {
    const theme = useTheme();
    return (
      <ThemeLibrary
        {...theme}
        customThemes={getCustomThemes()}
        initialAppearance="dark"
        isImportOpen={false}
        onImportOpenChange={vi.fn()}
      />
    );
  }
  try {
    const theme = installCustomTheme(
      parseThemeFile({
        version: THEME_FILE_VERSION,
        name: "Dusk",
        appearance: "dark",
        colors: { canvas: "#171723" },
      }),
    );
    const mix = { light: "pending-light", dark: theme.id };
    localStorage.setItem(THEME_HALVES_STORAGE_KEY, JSON.stringify(mix));
    await act(async () => root.render(<Library />));
    await act(async () =>
      document.querySelector<HTMLElement>('[aria-label="Remove Dusk"]')!.click(),
    );
    const write = Storage.prototype.setItem;
    const blocked = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
      this: Storage,
      key,
      value,
    ) {
      if (key === CUSTOM_THEMES_STORAGE_KEY) throw new Error("Disk full");
      write.call(this, key, value);
    });
    const remove = () =>
      act(async () =>
        [...document.querySelectorAll("button")]
          .find((b) => b.textContent === "Remove theme")!
          .click(),
      );
    await remove();
    expect(getCustomThemes()).toHaveLength(1);
    expect(readThemeHalvesRaw()).toEqual(mix);
    blocked.mockRestore();
    await remove();
    expect(getCustomThemes()).toHaveLength(0);
    expect(readThemeHalvesRaw()).toEqual({ light: mix.light });
  } finally {
    vi.restoreAllMocks();
    await act(async () => root.unmount());
    document.body.replaceChildren();
    localStorage.clear();
    invalidateCustomThemes();
    vi.unstubAllGlobals();
  }
});

it("rolls back a single palette import when its selection fails and lets the same paste retry", async () => {
  __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => Object.assign(new EventTarget(), { matches: false }));
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  try {
    const close = vi.fn();
    const select = vi.fn(() => true).mockReturnValueOnce(false);
    await act(async () =>
      root.render(
        <ThemeLibrary
          theme="system"
          setTheme={() => true}
          appearanceMode="system"
          setAppearanceMode={() => true}
          customThemes={[]}
          initialAppearance="dark"
          refreshTheme={vi.fn()}
          isImportOpen
          onImportOpenChange={close}
          themeHalves={null}
          setThemeHalf={select}
        />,
      ),
    );
    const paste = document.querySelector<HTMLTextAreaElement>('[aria-label="Theme JSON"]')!;
    const json = JSON.stringify({
      version: THEME_FILE_VERSION,
      name: "Opal",
      appearance: "dark",
      colors: { canvas: "#171723" },
    });
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
        paste,
        json,
      );
      paste.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const add = () =>
      act(async () =>
        [...document.querySelectorAll("button")]
          .findLast((b) => b.textContent === "Add theme")!
          .click(),
      );
    await add();
    invalidateCustomThemes();
    expect(getCustomThemes()).toHaveLength(0);
    expect(close).not.toHaveBeenCalled();
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("Theme not added");
    expect(paste.value).toBe(json);
    await add();
    expect(close).toHaveBeenCalledWith(false);
    expect(getCustomThemes().map((t) => t.label)).toEqual(["Opal"]);
  } finally {
    await act(async () => root.unmount());
    document.body.replaceChildren();
    localStorage.clear();
    invalidateCustomThemes();
    vi.unstubAllGlobals();
  }
});

it("keeps an active theme renamed while its removal question is open", async () => {
  __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => Object.assign(new EventTarget(), { matches: false }));
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  try {
    const theme = installCustomTheme(
      parseThemeFile({
        version: THEME_FILE_VERSION,
        name: "Reef",
        appearance: "light",
        colors: { canvas: "#ffffff" },
      }),
    );
    const setTheme = vi.fn(() => true);
    const render = () =>
      act(async () =>
        root.render(
          <ThemeLibrary
            theme={theme.id}
            setTheme={setTheme}
            appearanceMode="light"
            setAppearanceMode={() => true}
            customThemes={getCustomThemes()}
            initialAppearance="light"
            refreshTheme={vi.fn()}
            isImportOpen={false}
            onImportOpenChange={vi.fn()}
            themeHalves={null}
            setThemeHalf={() => true}
          />,
        ),
      );
    await render();
    await act(async () =>
      document.querySelector<HTMLElement>('[aria-label="Remove Reef"]')!.click(),
    );
    const hide = (screenRecordingPrivacy: boolean) =>
      act(async () =>
        receiveWindowMessage({ type: "settings", patch: { screenRecordingPrivacy } }),
      );
    await hide(true);
    expect(document.body.textContent).not.toContain("Reef");
    expect(document.querySelector('[aria-label*="Reef"]')).toBeNull();
    expect(document.body.textContent).toMatch(/Theme [a-z0-9]{7}/);
    await hide(false);
    expect(document.body.textContent).toContain("Reef");
    await act(async () => {
      updateCustomTheme({ ...theme, label: "Lake" });
    });
    await render();
    await act(async () =>
      [...document.querySelectorAll("button")]
        .find((b) => b.textContent === "Remove theme")!
        .click(),
    );
    expect(getCustomThemes().map((t) => t.label)).toEqual(["Lake"]);
    expect(setTheme).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    document.body.replaceChildren();
    localStorage.clear();
    invalidateCustomThemes();
    vi.unstubAllGlobals();
  }
});
