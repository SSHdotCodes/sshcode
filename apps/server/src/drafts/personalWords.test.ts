import { describe, expect, it } from "vite-plus/test";
import { countPersonalWords } from "./personalWords.ts";

describe("countPersonalWords", () => {
  it("counts words the owner types at least twice, lowercased", () => {
    expect(countPersonalWords(["have agy check Kubo", "agy and kubo again", "once only"])).toEqual([
      { word: "agy", count: 2 },
      { word: "kubo", count: 2 },
    ]);
  });

  it("skips code, links, paths and emails", () => {
    const texts = [
      "run `pnpm exec vitest` then ```\nconst foo = bar\n``` see https://example.com/path",
      "run `pnpm exec vitest` in ~/repo/apps and mail someone@example.com",
    ];
    expect(countPersonalWords(texts)).toEqual([{ word: "run", count: 2 }]);
  });

  it("keeps apostrophes inside words but not trailing ones", () => {
    expect(countPersonalWords(["don't stop", "don't the dogs' bowls", "dogs"])).toEqual([
      { word: "dogs", count: 2 },
      { word: "don't", count: 2 },
    ]);
  });
});
