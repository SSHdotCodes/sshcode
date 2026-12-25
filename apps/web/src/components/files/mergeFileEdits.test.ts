import { describe, expect, it } from "vite-plus/test";

import { editBetween, mergeFileEdits } from "./mergeFileEdits";

const base = "one\ntwo\nthree\nfour\nfive\n";

describe("mergeFileEdits", () => {
  it.each([
    [
      "changed lines apart",
      "ONE\ntwo\nthree\nfour\nfive\n",
      "one\ntwo\nthree\nFOUR\nfive\n",
      "ONE\ntwo\nthree\nFOUR\nfive\n",
    ],
    ["an added and a removed line", `zero\n${base}`, "one\ntwo\nfive\n", "zero\none\ntwo\nfive\n"],
    [
      "text added at the end",
      "one\n2\nthree\nfour\nfive\n",
      `${base}six\n`,
      "one\n2\nthree\nfour\nfive\nsix\n",
    ],
  ])("keeps both sides of %s, whoever made which", (_name, mine, theirs, both) => {
    expect(mergeFileEdits(base, mine, theirs)).toBe(both);
    expect(mergeFileEdits(base, theirs, mine)).toBe(both);
  });

  it("leaves the same or neighbouring lines to the person", () => {
    expect(
      mergeFileEdits(base, "one\nmine\nthree\nfour\nfive\n", "one\ntheirs\nthree\nfour\nfive\n"),
    ).toBeNull();
    expect(
      mergeFileEdits(base, "one\nmine\nthree\nfour\nfive\n", "one\ntwo\ntheirs\nfour\nfive\n"),
    ).toBeNull();
    // Both added a line in the same place, so nothing says which comes first.
    expect(mergeFileEdits(base, `${base}mine\n`, `${base}theirs\n`)).toBeNull();
  });

  it("takes the only change there is", () => {
    expect(mergeFileEdits(base, base, "theirs")).toBe("theirs");
    expect(mergeFileEdits(base, "mine", base)).toBe("mine");
    expect(mergeFileEdits(base, "same", "same")).toBe("same");
  });
});

describe("editBetween", () => {
  const apply = (text: string, next: string) => {
    const { range, newText } = editBetween(text, next);
    // Lines as the editor counts them.
    const lines = text.split(/(?<=\r\n|\n|\r(?!\n))/);
    const offset = ({ line, character }: { line: number; character: number }) =>
      lines.slice(0, line).join("").length + character;
    return text.slice(0, offset(range.start)) + newText + text.slice(offset(range.end));
  };

  it("replaces only the lines that differ, so a caret elsewhere stays where it is", () => {
    expect(editBetween("one\ntwo\nthree\n", "one\nTWO\nthree\n")).toEqual({
      range: { start: { line: 1, character: 0 }, end: { line: 2, character: 0 } },
      newText: "TWO\n",
    });
    expect(editBetween("one\ntwo", "zero\none\ntwo")).toEqual({
      range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
      newText: "zero\n",
    });
  });

  it("always ends in the next text", () => {
    const texts = ["", "\n", "a", "a\n", "\na", "a\nb", "a\r\nb\r\n", "b\nb\nb", "\n\n", "a\n\nb"];
    texts.push("a\rb\rc\n", "a\rb\nc\rd", "c\r", "\r\r\nb");
    for (const text of texts)
      for (const next of texts) expect([text, next, apply(text, next)]).toEqual([text, next, next]);
  });
});
