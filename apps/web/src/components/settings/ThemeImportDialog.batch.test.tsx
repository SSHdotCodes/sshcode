// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { deferred } from "../../test/deferred";

import {
  getCustomThemes,
  installCustomTheme,
  invalidateCustomThemes,
  parseThemeFile,
  THEME_FILE_VERSION,
} from "../../themePalette";

vi.mock("./ThemeSearchSection", () => ({ ThemeSearchSection: () => null }));

import { ThemeImportDialog } from "./ThemeImportDialog";

it("ignores a late desktop file selection after leaving the import and reports a picker failure", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  const pick = deferred<unknown>();
  const pickThemeFiles = vi
    .fn()
    .mockReturnValueOnce(pick.promise)
    .mockRejectedValueOnce(new Error("Unavailable"));
  window.desktopBridge = { pickThemeFiles } as unknown as NonNullable<typeof window.desktopBridge>;
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const imported = vi.fn();
  const render = (open: boolean) =>
    act(async () =>
      root.render(
        <ThemeImportDialog
          open={open}
          onOpenChange={vi.fn()}
          onImported={() => true}
          onImportedMany={imported}
        />,
      ),
    );
  const choose = () =>
    act(async () =>
      [...document.querySelectorAll("button")]
        .find((b) => b.textContent === "Choose files")!
        .click(),
    );
  const file = (name: string) => {
    const text = JSON.stringify({
      version: THEME_FILE_VERSION,
      name,
      appearance: "dark",
      colors: { canvas: "#07152f" },
    });
    return { name: name + ".json", size: text.length, text };
  };
  const before = getCustomThemes().map((theme) => theme.id);
  try {
    await render(true);
    await choose();
    await render(false);
    await render(true);
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    await act(async () => pick.resolve([file("Meadow"), file("River")]));
    invalidateCustomThemes();
    expect(getCustomThemes().map((theme) => theme.id)).toEqual(before);
    expect(imported).not.toHaveBeenCalled();
    await choose();
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("Could not open");
  } finally {
    await act(async () => root.unmount());
    document.body.replaceChildren();
    delete window.desktopBridge;
    localStorage.clear();
    invalidateCustomThemes();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it("offers the themes already there also when another file of the batch is broken", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const dusk = {
    version: THEME_FILE_VERSION,
    name: "Dusk",
    appearance: "dark",
    colors: { canvas: "#07152f", accent: "#67c2ff" },
  };
  installCustomTheme(parseThemeFile(dusk));
  expect(getCustomThemes()).toHaveLength(1);

  const onOpenChange = vi.fn();
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () =>
    root.render(
      <ThemeImportDialog
        open
        onOpenChange={onOpenChange}
        onImported={() => true}
        onImportedMany={vi.fn()}
      />,
    ),
  );
  const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
  const drop = async (...files: Array<{ name: string; text: string }>) => {
    Object.defineProperty(input, "files", {
      configurable: true,
      value: files.map(({ name, text }) => ({ name, size: text.length, text: async () => text })),
    });
    await act(async () => input.dispatchEvent(new Event("change", { bubbles: true })));
  };
  await drop({ name: "broken.json", text: "{" }, { name: "dusk.json", text: JSON.stringify(dusk) });
  expect(document.querySelector('[role="alert"]')?.textContent).toContain("broken.json");
  expect(document.body.textContent).toContain("Already installed");
  await act(async () =>
    [...document.querySelectorAll("button")]
      .find((button) => button.textContent === "Update existing")!
      .click(),
  );
  expect(onOpenChange).toHaveBeenLastCalledWith(false);

  await act(async () => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

it("says so when the picked file has no text, and keeps what was pasted", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  window.desktopBridge = {
    pickThemeFiles: async () => [{ name: "locked.json", size: 0, text: "" }],
  } as unknown as NonNullable<typeof window.desktopBridge>;
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () =>
    root.render(
      <ThemeImportDialog
        open
        onOpenChange={vi.fn()}
        onImported={() => true}
        onImportedMany={vi.fn()}
      />,
    ),
  );
  const pasted = document.querySelector<HTMLTextAreaElement>('[aria-label="Theme JSON"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
      pasted,
      "{ }",
    );
    pasted.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () =>
    [...document.querySelectorAll("button")]
      .find((button) => /choose/i.test(button.textContent))!
      .click(),
  );
  expect(document.querySelector('[role="alert"]')?.textContent).toContain("could not be read");
  expect(pasted.value).toBe("{ }");
  await act(async () => root.unmount());
  document.body.replaceChildren();
  delete window.desktopBridge;
  vi.unstubAllGlobals();
});

it("imports VS Code theme files that contain JSONC comments and trailing commas", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const onImported = vi.fn((_theme: unknown) => true);
  const onImportedMany = vi.fn();
  const onOpenChange = vi.fn();
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () =>
    root.render(
      <ThemeImportDialog
        open
        onOpenChange={onOpenChange}
        onImported={onImported}
        onImportedMany={onImportedMany}
      />,
    ),
  );

  const jsonc = `{
    // VS Code theme with comment and trailing comma
    "name": "Cold Night",
    "type": "dark",
    "colors": {
      "editor.background": "#111827",
      "editor.foreground": "#f3f4f6",
      "sideBar.background": "#0f172a",
      "button.background": "#3b82f6",
    },
  }`;
  const editor = document.querySelector<HTMLTextAreaElement>('[aria-label="Theme JSON"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
      editor,
      jsonc,
    );
    editor.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () =>
    [...document.querySelectorAll("button")]
      .find((button) => button.textContent?.trim() === "Add theme")!
      .click(),
  );
  expect(document.querySelector('[role="alert"]')).toBeNull();
  expect(onImported).toHaveBeenCalledOnce();
  expect(onImported.mock.calls[0]![0]).toMatchObject({ label: "Cold Night", appearance: "dark" });

  // Multi-file drop of JSONC VS Code themes should also succeed.
  const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
  const jsoncLight = `{
    /* Light companion */
    "name": "Cold Day",
    "type": "light",
    "colors": {
      "editor.background": "#ffffff",
      "editor.foreground": "#111827",
    },
  }`;
  const jsoncDark = `{
    // Dark companion
    "name": "Cold Midnight",
    "type": "dark",
    "colors": {
      "editor.background": "#0b1120",
      "editor.foreground": "#e2e8f0",
    },
  }`;
  Object.defineProperty(input, "files", {
    configurable: true,
    value: [
      { name: "cold-day.json", size: jsoncLight.length, text: async () => jsoncLight },
      { name: "cold-midnight.json", size: jsoncDark.length, text: async () => jsoncDark },
    ],
  });
  await act(async () => input.dispatchEvent(new Event("change", { bubbles: true })));
  expect(document.querySelector('[role="alert"]')).toBeNull();
  expect(onImportedMany).toHaveBeenCalledOnce();

  await act(async () => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});
