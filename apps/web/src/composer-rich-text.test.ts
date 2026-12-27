import { describe, expect, it } from "vite-plus/test";

import { parseInlineMarkdown } from "./composer-rich-text";

describe("composer rich text markdown", () => {
  it("parses bold markers into styled spans", () => {
    expect(parseInlineMarkdown("hello **bold** world")).toEqual([
      { text: "hello ", marks: [] },
      { text: "bold", marks: ["bold"] },
      { text: " world", marks: [] },
    ]);
  });

  it("preserves unmatched markers, escaped markers, and identifiers", () => {
    for (const text of [
      "plain text",
      "snake_case",
      "ملفٌ_اول و ملفٌ_ثاني",
      "файл_один и файл_два",
      "𐐀_𐐁_𐐂 and 𠀀_𠀁_𠀂",
      "unmatched **",
      "** spaced **",
      "\\*literal\\*",
      "sk-ab****yz and 4242********4242",
      "a~~~~b",
      "Name (____)",
    ]) {
      expect(parseInlineMarkdown(text)).toEqual([{ text, marks: [] }]);
    }
  });

  it("keeps underscores inside an emphasized filename", () => {
    expect(parseInlineMarkdown("_файл_один.py_ now")).toEqual([
      { text: "файл_один.py", marks: ["italic"], underscored: ["italic"] },
      { text: " now", marks: [] },
    ]);
  });

  it("renders triple markers and nested styles", () => {
    expect(parseInlineMarkdown("***both***")).toEqual([
      { text: "both", marks: ["bold", "italic"] },
    ]);
    expect(parseInlineMarkdown("***Note:** read this*")).toEqual([
      { text: "Note:", marks: ["italic", "bold"] },
      { text: " read this", marks: ["italic"] },
    ]);
    expect(parseInlineMarkdown("***a** b **c***")).toEqual([
      { text: "a", marks: ["italic", "bold"] },
      { text: " b ", marks: ["italic"] },
      { text: "c", marks: ["italic", "bold"] },
    ]);
    expect(parseInlineMarkdown("*a **b** c*")).toEqual([
      { text: "a ", marks: ["italic"] },
      { text: "b", marks: ["italic", "bold"] },
      { text: " c", marks: ["italic"] },
    ]);
    expect(parseInlineMarkdown("**a `code` c**")).toEqual([
      { text: "a ", marks: ["bold"] },
      { text: "code", marks: ["bold", "code"] },
      { text: " c", marks: ["bold"] },
    ]);
  });

  it("preserves crossing italic and bold spans", () => {
    expect(parseInlineMarkdown("*a**b*****c**")).toEqual([
      { text: "a", marks: ["italic"] },
      { text: "b", marks: ["italic", "bold"] },
      { text: "c", marks: ["bold"] },
    ]);
  });

  it("keeps repeated and alternate delimiters literal inside an active mark", () => {
    const repeated = "*".repeat(10_000);
    expect(parseInlineMarkdown(repeated + "text" + repeated)).toEqual([
      { text: repeated.slice(2) + "text", marks: ["bold"] },
      { text: repeated.slice(2), marks: [] },
    ]);
    const alternate = "__".repeat(5_000);
    expect(parseInlineMarkdown("**~~" + alternate + "text" + alternate + "~~**")).toEqual([
      { text: alternate + "text" + alternate, marks: ["bold", "strike"] },
    ]);
  });

  it("keeps a run of markers that would close a style and open it again", () => {
    expect(parseInlineMarkdown("**sk-ab****yz**")).toEqual([
      { text: "sk-ab****yz", marks: ["bold"] },
    ]);
    expect(parseInlineMarkdown("~~a~~~~b~~")).toEqual([{ text: "a~~~~b", marks: ["strike"] }]);
    expect(parseInlineMarkdown("***a**b***")).toEqual([
      { text: "a**b", marks: ["bold", "italic"] },
    ]);
  });

  it("keeps code span contents literal", () => {
    expect(parseInlineMarkdown("`**not bold**`")).toEqual([
      { text: "**not bold**", marks: ["code"] },
    ]);
  });
});
