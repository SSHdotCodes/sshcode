// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import {
  getCustomThemes,
  installCustomTheme,
  parseThemeFile,
  THEME_FILE_VERSION,
} from "../../themePalette";

vi.mock("./ThemeSearchSection", () => ({ ThemeSearchSection: () => null }));

import { ThemeImportDialog } from "./ThemeImportDialog";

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
