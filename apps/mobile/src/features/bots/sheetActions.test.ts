import { describe, expect, it } from "vite-plus/test";

import { androidSheetActions } from "./sheetActions";

describe("androidSheetActions", () => {
  it("keeps a sheet's own action on Android instead of dropping it", () => {
    const onPress = () => {};
    expect(androidSheetActions({ label: "Link", onPress, disabled: true })).toEqual([
      { accessibilityLabel: "Link", icon: "checkmark", onPress, disabled: true },
    ]);
  });

  it("adds nothing for the default Done, which back already covers", () => {
    expect(androidSheetActions(undefined)).toEqual([]);
  });
});
