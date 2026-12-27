// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import {
  getCustomThemes,
  getThemeColorsForMode,
  installCustomTheme,
  invalidateCustomThemes,
  parseThemeFile,
  THEME_FILE_VERSION,
  themeColorToHex,
  updateCustomTheme,
  type ThemeAppearance,
  type ThemeDefinition,
} from "../../themePalette";
import { ThemeEditorPanel } from "./ThemeEditorPanel";

let container: HTMLDivElement;
let root: Root;
const onSaved = vi.fn((_theme: ThemeDefinition) => true);

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear();
  invalidateCustomThemes();
  onSaved.mockClear();
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  localStorage.clear();
  invalidateCustomThemes();
  vi.unstubAllGlobals();
});

async function open(
  props: { seedTheme?: ThemeDefinition; seedName?: string; editingTheme?: ThemeDefinition } = {},
) {
  await act(async () =>
    root.render(
      <ThemeEditorPanel
        open
        onOpenChange={() => undefined}
        onSaved={onSaved}
        editingTheme={null}
        initialAppearance="light"
        restoreTheme={() => undefined}
        {...props}
      />,
    ),
  );
}

const input = (label: string) =>
  container.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;

async function setInput(element: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(element, value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function press(name: string) {
  const button = [...container.querySelectorAll("button")].find(
    (candidate) => candidate.textContent === name,
  )!;
  await act(async () => button.click());
}

const savedHex = (appearance: ThemeAppearance, role: "canvas" | "accent") => {
  const theme = onSaved.mock.calls.at(-1)![0];
  const colors = getThemeColorsForMode(theme, appearance);
  return colors ? themeColorToHex(colors[role]) : null;
};

it("keeps the light colors when dark ones were chosen before the theme was created", async () => {
  await open();
  await setInput(
    container.querySelector<HTMLInputElement>('input[placeholder="e.g. Aurora"]')!,
    "Mine",
  );
  await setInput(input("Accent hex value"), "#1f6e4a");
  await press("Dark");
  await setInput(input("Accent hex value"), "#7241b8");
  await press("Create theme");
  expect(savedHex("dark", "accent")).toBe("#7241b8");
  expect(savedHex("light", "accent")).toBe("#1f6e4a");
});

it("copies both sides of a theme that is duplicated", async () => {
  const seedTheme = installCustomTheme(
    parseThemeFile({
      version: THEME_FILE_VERSION,
      name: "Both sides",
      appearance: "light",
      colors: { accent: "#1f6e4a" },
      variants: { dark: { accent: "#7241b8" } },
    }),
  );
  await open({ seedTheme, seedName: "Both sides copy" });
  await press("Create theme");
  expect(savedHex("light", "accent")).toBe("#1f6e4a");
  expect(savedHex("dark", "accent")).toBe("#7241b8");
});

it("creates a one-sided theme when only one side was touched", async () => {
  await open();
  await setInput(
    container.querySelector<HTMLInputElement>('input[placeholder="e.g. Aurora"]')!,
    "Mine",
  );
  await setInput(input("Accent hex value"), "#1f6e4a");
  await press("Create theme");
  expect(savedHex("light", "accent")).toBe("#1f6e4a");
  expect(savedHex("dark", "accent")).toBeNull();
});

it("saves the colors on screen after going back from advanced to two colors", async () => {
  await open();
  await setInput(
    container.querySelector<HTMLInputElement>('input[placeholder="e.g. Aurora"]')!,
    "Mine",
  );
  const advanced = container.querySelector<HTMLElement>('[role="switch"]')!;
  await act(async () => advanced.click());
  await setInput(input("Surface hex value"), "#ff0000");
  await press("Dark");
  await act(async () => advanced.click());
  await press("Light");
  await press("Create theme");
  const saved = getThemeColorsForMode(onSaved.mock.calls.at(-1)![0], "light")!;
  expect(themeColorToHex(saved.surface)).not.toBe("#ff0000");
});

it("does not claim that a new theme was saved when it was taken back", async () => {
  onSaved.mockReturnValueOnce(false);
  await open();
  await setInput(
    container.querySelector<HTMLInputElement>('input[placeholder="e.g. Aurora"]')!,
    "Mine",
  );
  await press("Create theme");
  expect(getCustomThemes()).toEqual([]);
  expect(container.textContent).toContain("it was not saved");
  expect(container.textContent).not.toContain("Theme saved");
});

const nameField = () =>
  container.querySelector<HTMLInputElement>('input[placeholder="e.g. Aurora"]')!;
const installLight = (name: string, id?: string) =>
  installCustomTheme(
    parseThemeFile({
      version: THEME_FILE_VERSION,
      ...(id ? { id } : {}),
      name,
      appearance: "light",
      colors: { accent: "#1f6e4a" },
    }),
  );

it("goes back to the side you were on when the name only passed through another theme's", async () => {
  installLight("Test");
  await open();
  await setInput(input("Accent hex value"), "#0a5fa8");
  // Typed one key after the other, the name is "Test" for a moment.
  await setInput(nameField(), "Test");
  await setInput(nameField(), "Test 2");
  await press("Create theme");
  expect(savedHex("light", "accent")).toBe("#0a5fa8");
  expect(savedHex("dark", "accent")).toBeNull();
});

it("does not add a new theme to one that was renamed from the same name", async () => {
  installLight("Night", "aurora");
  await open();
  await setInput(input("Accent hex value"), "#0a5fa8");
  await setInput(nameField(), "Aurora");
  await press("Create theme");
  expect(getCustomThemes().map((theme) => theme.label)).toEqual(["Night", "Aurora"]);
  expect(savedHex("light", "accent")).toBe("#0a5fa8");
});

it("keeps themes apart whose names differ only in signs", async () => {
  installLight("C#");
  await open();
  await setInput(input("Accent hex value"), "#0a5fa8");
  await setInput(nameField(), "C++");
  await press("Create theme");
  expect(getCustomThemes().map((theme) => theme.label)).toEqual(["C#", "C++"]);
  expect(savedHex("light", "accent")).toBe("#0a5fa8");
});

it("a rename keeps the palette saved while the editor was open", async () => {
  const original = installLight("Reef");
  await open({ editingTheme: original });
  await setInput(
    container.querySelector<HTMLInputElement>('input[placeholder="Theme name"]')!,
    "River",
  );
  const latest = updateCustomTheme({
    ...original,
    colors: { ...original.colors, accent: "#7241b8" },
  });
  await open({ editingTheme: latest });
  await press("Save changes");
  expect(getCustomThemes()[0]?.label).toBe("River");
  expect(savedHex("light", "accent")).toBe("#7241b8");
});

it("keeps both drafts when two editors change the same palette", async () => {
  const original = installLight("Reef");
  await open({ editingTheme: original });
  await setInput(input("Accent hex value"), "#0a5fa8");
  const latest = updateCustomTheme({
    ...original,
    colors: { ...original.colors, accent: "#7241b8" },
  });
  await open({ editingTheme: latest });
  await press("Save changes");
  expect(onSaved).not.toHaveBeenCalled();
  expect(container.textContent).toContain("changed in another window");
  expect(input("Accent hex value").value).toBe("#0a5fa8");
  expect(getCustomThemes()[0]).toEqual(latest);
});

it("lets a new theme be called like a built-in one", async () => {
  await open();
  await setInput(nameField(), "Dark");
  await press("Create theme");
  expect(getCustomThemes().map((theme) => theme.label)).toEqual(["Dark"]);
});

it("names the field whose text is not a color, and saves nothing in its place", async () => {
  await open();
  await setInput(nameField(), "Broken");
  await setInput(input("Background hex value"), "#zzz");
  await press("Create theme");
  expect(container.textContent).toContain("Background needs a color like #1b4ed8.");

  // A good color first, then a broken one: the standard color must not step in silently.
  await setInput(input("Background hex value"), "#ffeedd");
  await setInput(input("Background hex value"), "#ffeed");
  await press("Dark");
  await press("Create theme");
  expect(container.textContent).toContain("Background (light) needs a color like #1b4ed8.");
  expect(getCustomThemes()).toEqual([]);
});
