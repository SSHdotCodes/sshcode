import { describe, expect, it } from "vite-plus/test";

import {
  composerEditorHeight,
  estimatedComposerCardHeight,
  EXPANDED_COMPOSER_EDITOR_STYLE,
} from "./composerEditorLayout";

const expanded = {
  lineHeight: 22,
  contentInsetVertical: 0,
  style: EXPANDED_COMPOSER_EDITOR_STYLE,
};

describe("native composer height", () => {
  it("reserves one line and the toolbar before the first native measurement", () => {
    expect(estimatedComposerCardHeight(14)).toBe(104);
    expect(estimatedComposerCardHeight(12)).toBe(102);
  });

  it("grows from the minimum, caps long drafts, and shrinks after deleting text", () => {
    expect(
      [0, 22, 44, 96.2, 240, 44, 22].map((contentHeight) =>
        composerEditorHeight({ ...expanded, contentHeight }),
      ),
    ).toEqual([36, 36, 44, 97, 160, 44, 36]);
  });

  it("keeps the collapsed pill one line tall even with a long draft", () => {
    expect(
      composerEditorHeight({
        ...expanded,
        contentHeight: 240,
        contentInsetVertical: 6,
        style: { height: 36 },
      }),
    ).toBe(36);
  });

  it("makes room for the iOS text size setting in a collapsed composer", () => {
    expect(
      composerEditorHeight({
        contentHeight: 100,
        lineHeight: 44,
        contentInsetVertical: 6,
        style: { height: 36 },
      }),
    ).toBe(56);
  });

  it("ignores invalid native measurements and preserves percentage heights", () => {
    expect(composerEditorHeight({ ...expanded, contentHeight: NaN })).toBe(36);
    expect(
      composerEditorHeight({ ...expanded, contentHeight: 100, style: { height: "100%" } }),
    ).toBeUndefined();
  });
});
