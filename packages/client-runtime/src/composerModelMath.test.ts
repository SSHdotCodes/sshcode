import { describe, expect, it } from "vite-plus/test";

import { composerModelMathRanges } from "./composerModelMath.ts";

describe("composerModelMathRanges", () => {
  it("leaves shell special parameters as composer text", () => {
    expect(
      composerModelMathRanges('hostname; echo "rc=$?"; type -a hostname; uname -n; echo "rc2=$?"'),
    ).toEqual([]);
  });

  it("still ranges a single-dollar formula", () => {
    expect(composerModelMathRanges("Use $x^2$ here")).toEqual([{ start: 4, end: 9 }]);
  });
});
