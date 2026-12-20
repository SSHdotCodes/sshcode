import { describe, expect, it } from "vite-plus/test";

import {
  derivePendingUserInputMaxHeight,
  multiSelectHint,
  questionScrollMaxHeight,
  questionTileColumns,
  questionTileRows,
  splitRecommendedOptionLabel,
} from "./pendingUserInputLayout";

describe("derivePendingUserInputMaxHeight", () => {
  it("leaves the question visible above iPhone tabs until the keyboard opens", () => {
    const phone = {
      windowHeight: 874,
      navigationHeaderHeight: 116,
      composerOverlapHeight: 199,
    };
    expect(derivePendingUserInputMaxHeight({ ...phone, keyboardHeight: 0 })).toBe(547);
    expect(derivePendingUserInputMaxHeight({ ...phone, keyboardHeight: 336 })).toBe(211);
  });

  it("fits the status controls between a tall question and the title on both Duo displays", () => {
    for (const windowHeight of [678, 683, 960]) {
      const compact = {
        windowHeight,
        navigationHeaderHeight: 82,
        composerOverlapHeight: 94,
        keyboardHeight: 0,
      };
      const floatingControlHeight = 48.5;
      const height = derivePendingUserInputMaxHeight({ ...compact, floatingControlHeight });
      expect(
        height +
          compact.navigationHeaderHeight +
          compact.composerOverlapHeight +
          floatingControlHeight +
          8 +
          12,
      ).toBeLessThanOrEqual(windowHeight);
      expect(
        questionScrollMaxHeight({ cardMaxHeight: height, headerHeight: 64, footerHeight: 48 }),
      ).toBeGreaterThan(260);
    }
  });

  it("caps a tall portrait viewport", () => {
    expect(
      derivePendingUserInputMaxHeight({
        windowHeight: 932,
        keyboardHeight: 0,
        navigationHeaderHeight: 103,
        composerOverlapHeight: 94,
      }),
    ).toBe(560);
  });

  it("subtracts the keyboard while editing a custom answer", () => {
    expect(
      derivePendingUserInputMaxHeight({
        windowHeight: 932,
        keyboardHeight: 336,
        navigationHeaderHeight: 103,
        composerOverlapHeight: 94,
      }),
    ).toBe(387);
  });

  it("leaves a scroll viewport for the custom answer when the keyboard is open", () => {
    const phone = {
      windowHeight: 874,
      navigationHeaderHeight: 116,
      composerOverlapHeight: 199,
    };
    const cardMaxHeight = derivePendingUserInputMaxHeight({ ...phone, keyboardHeight: 336 });
    const scrollHeight = questionScrollMaxHeight({
      cardMaxHeight,
      headerHeight: 44,
      footerHeight: 52,
    });

    expect(cardMaxHeight).toBe(211);
    expect(scrollHeight).toBeGreaterThanOrEqual(54);
  });

  it("keeps the fixed action area usable in a short keyboard-open viewport", () => {
    expect(
      derivePendingUserInputMaxHeight({
        windowHeight: 375,
        keyboardHeight: 240,
        navigationHeaderHeight: 44,
        composerOverlapHeight: 94,
      }),
    ).toBe(160);
  });
});

describe("picture option tiles", () => {
  it("uses two columns at phone width and three only for exactly three on a wide screen", () => {
    expect(questionTileColumns({ optionCount: 2, windowWidth: 390 })).toBe(2);
    expect(questionTileColumns({ optionCount: 3, windowWidth: 390 })).toBe(2);
    expect(questionTileColumns({ optionCount: 4, windowWidth: 390 })).toBe(2);
    expect(questionTileColumns({ optionCount: 3, windowWidth: 820 })).toBe(3);
    expect(questionTileColumns({ optionCount: 4, windowWidth: 820 })).toBe(2);
  });

  it("pads the last row so a lone option keeps a tile's width", () => {
    expect(questionTileRows(["a", "b", "c"], 2)).toEqual([
      { items: ["a", "b"], emptyColumns: 0 },
      { items: ["c"], emptyColumns: 1 },
    ]);
    expect(questionTileRows(["a", "b", "c"], 3)).toEqual([
      { items: ["a", "b", "c"], emptyColumns: 0 },
    ]);
    expect(questionTileRows(["a", "b"], 2)).toEqual([{ items: ["a", "b"], emptyColumns: 0 }]);
    expect(questionTileRows([], 2)).toEqual([]);
  });
});

describe("splitRecommendedOptionLabel", () => {
  it("moves the agent's (Recommended) mark off the label", () => {
    expect(splitRecommendedOptionLabel("Use SQLite (Recommended)")).toEqual({
      text: "Use SQLite",
      recommended: true,
    });
    expect(splitRecommendedOptionLabel("Keep both (recommended) ")).toEqual({
      text: "Keep both",
      recommended: true,
    });
  });

  it("leaves other labels, and a label that is only the mark, as they are", () => {
    expect(splitRecommendedOptionLabel("Use Postgres")).toEqual({
      text: "Use Postgres",
      recommended: false,
    });
    expect(splitRecommendedOptionLabel("(Recommended) first")).toEqual({
      text: "(Recommended) first",
      recommended: false,
    });
    expect(splitRecommendedOptionLabel("(Recommended)")).toEqual({
      text: "(Recommended)",
      recommended: false,
    });
  });
});

describe("multiSelectHint", () => {
  it("mentions typing only where the question takes the user's own words", () => {
    expect(multiSelectHint(undefined)).toBe(
      "Select one or more options. You can add your own words below too.",
    );
    expect(multiSelectHint(false)).toBe("Select one or more options.");
  });
});
