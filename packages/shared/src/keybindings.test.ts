import { describe, expect, it } from "vite-plus/test";
import {
  compileResolvedKeybindingsConfig,
  DEFAULT_RESOLVED_KEYBINDINGS,
  fixedShortcutKey,
  mergeWithDefaultKeybindings,
  parseKeybindingShortcut,
  resolveEventKeys,
} from "./keybindings.ts";

describe("plus-key shortcuts", () => {
  it("requires a literal plus key after the modifier separator", () => {
    expect(parseKeybindingShortcut("mod+")).toBeNull();
    expect(parseKeybindingShortcut("mod+a+++")).toBeNull();
    expect(parseKeybindingShortcut("mod+++")).toBeNull();
    expect(parseKeybindingShortcut("mod++")).toMatchObject({ key: "+", modKey: true });
    expect(parseKeybindingShortcut("+")).toMatchObject({ key: "+" });
  });
});

describe("prompt shortcut compatibility", () => {
  it("fills prompt navigation defaults from older servers while retaining custom bindings", () => {
    const older = DEFAULT_RESOLVED_KEYBINDINGS.filter(
      (binding) =>
        binding.command !== "chat.previousPrompt" && binding.command !== "chat.nextPrompt",
    );
    const custom = compileResolvedKeybindingsConfig([
      { key: "ctrl+shift+p", command: "chat.previousPrompt" },
    ]);
    const merged = mergeWithDefaultKeybindings([...older, ...custom]);
    expect(merged.filter((binding) => binding.command === "chat.previousPrompt")).toEqual(custom);
    expect(merged.find((binding) => binding.command === "chat.nextPrompt")?.shortcut).toMatchObject(
      { key: "arrowdown", modKey: true, altKey: true },
    );
  });
});

describe("non-US keyboard layout matching", () => {
  const base = { metaKey: true, ctrlKey: false, shiftKey: false, altKey: false };

  it("matches shortcuts by the layout letter on French AZERTY and German QWERTZ", () => {
    // French AZERTY: "," / "?" sits on physical KeyM and must not fire "m" (modelPicker.toggle).
    expect(resolveEventKeys({ ...base, shiftKey: true, key: "?", code: "KeyM" })).toEqual(
      new Set(["?"]),
    );
    expect(resolveEventKeys({ ...base, key: ",", code: "KeyM" })).toEqual(new Set([","]));
    // French AZERTY: "M" sits on physical Semicolon and must match "m".
    expect(resolveEventKeys({ ...base, shiftKey: true, key: "M", code: "Semicolon" })).toEqual(
      new Set(["m"]),
    );
    // German QWERTZ: "Z" sits on physical KeyY and "Y" sits on physical KeyZ.
    expect(resolveEventKeys({ ...base, key: "z", code: "KeyY" })).toEqual(new Set(["z"]));
    expect(resolveEventKeys({ ...base, key: "y", code: "KeyZ" })).toEqual(new Set(["y"]));
  });

  it("reads a fixed shortcut by its place only where the layout has no Latin letters", () => {
    expect(fixedShortcutKey({ key: "\u0421", code: "KeyC" })).toBe("c");
    expect(fixedShortcutKey({ key: "J", code: "KeyC" })).toBe("j");
    expect(fixedShortcutKey({ key: ",", code: "KeyM" })).toBe(",");
    expect(fixedShortcutKey({ key: "\u00e7", code: "KeyC", altKey: true })).toBe("\u00e7");
    expect(fixedShortcutKey({ key: "Esc", code: "Escape" })).toBe("escape");
  });

  it("keeps US Shift punctuation pairs, AZERTY digits, non-Latin letters, and macOS Option-letter fallbacks", () => {
    expect(resolveEventKeys({ ...base, shiftKey: true, key: "{", code: "BracketLeft" })).toEqual(
      new Set(["{", "["]),
    );
    expect(resolveEventKeys({ ...base, key: "&", code: "Digit1" })).toEqual(new Set(["&", "1"]));
    expect(resolveEventKeys({ ...base, altKey: true, key: "å", code: "KeyA" })).toEqual(
      new Set(["å", "a"]),
    );
    expect(resolveEventKeys({ ...base, key: "ф", code: "KeyA" })).toEqual(new Set(["ф", "a"]));
  });
});
