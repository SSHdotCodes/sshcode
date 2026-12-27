// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import {
  getCustomThemes,
  installCustomTheme,
  invalidateCustomThemes,
  parseThemeFile,
  THEME_FILE_VERSION,
  updateCustomTheme,
} from "../../themePalette";
import { ThemeLibrary } from "./ThemeSettings";

vi.mock("./ThemeImportDialog", () => ({ ThemeImportDialog: () => null }));

it("keeps an active theme renamed while its removal question is open", async () => {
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
