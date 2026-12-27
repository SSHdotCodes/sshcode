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

  it("keeps an edit in the middle of a file somebody changed at both ends", () => {
    const theirs = "ONE\ntwo\nthree\nfour\nFIVE\nsix\n";
    const mine = "one\ntwo\n3\nfour\nfive\n";
    const both = "ONE\ntwo\n3\nfour\nFIVE\nsix\n";
    expect(mergeFileEdits(base, mine, theirs)).toBe(both);
    expect(mergeFileEdits(base, theirs, mine)).toBe(both);
  });

  it("counts a change both made once", () => {
    expect(
      mergeFileEdits(base, "ONE\ntwo\nthree\nfour\nfive\nsix\n", "ONE\ntwo\nthree\n4\nfive\n"),
    ).toBe("ONE\ntwo\nthree\n4\nfive\nsix\n");
  });

  it("lets a kept edit win only where the two collide", () => {
    const keepMine = { keepMine: true } as const;
    expect(
      mergeFileEdits(
        base,
        "one\nmine\nthree\nfour\nfive\n",
        "zero\none\ntheirs\nthree\nfour\nFIVE\n",
        keepMine,
      ),
    ).toBe("zero\none\nmine\nthree\nfour\nFIVE\n");
    // Neighbouring lines do not collide once the person answered.
    expect(
      mergeFileEdits(
        "a = 1\nnote\n",
        "a = 1\nnote and more\n",
        "// header\na = 100\nnote\n",
        keepMine,
      ),
    ).toBe("// header\na = 100\nnote and more\n");
    expect(mergeFileEdits(base, `${base}mine\n`, `${base}theirs\n`, keepMine)).toBe(
      `${base}mine\n`,
    );
  });

  it("keeps both neighbours when a single edit overlaps a block of line edits", () => {
    const mine = "one\ntwo\nmine\nfour\nfive\n";
    const theirs = "one\nTWO\nTHREE\nFOUR\nfive\n";
    expect(mergeFileEdits(base, mine, theirs)).toBeNull();
    expect(mergeFileEdits(base, mine, theirs, { keepMine: true })).toBe(
      "one\nTWO\nmine\nFOUR\nfive\n",
    );
    expect(mergeFileEdits(base, mine, "one\nfive\n", { keepMine: true })).toBe("one\nmine\nfive\n");
  });

  it("keeps a new line in place between two lines the other editor rewrote", () => {
    const mine = "one\ntwo\nmine\nthree\nfour\nfive\n";
    const theirs = "one\nTWO\nTHREE\nfour\nfive\n";
    expect(mergeFileEdits(base, mine, theirs, { keepMine: true })).toBe(
      "one\nTWO\nmine\nTHREE\nfour\nfive\n",
    );
  });

  it("never loses or invents a line, whatever the two changed", () => {
    // A small fixed random sequence, so a failure can be repeated.
    let seed = 7;
    const random = (below: number) => {
      seed = (seed * 48_271) % 2_147_483_647;
      return seed % below;
    };
    const edit = (lines: ReadonlyArray<string>, who: string) => {
      const next = [...lines];
      for (let i = random(4); i >= 0; i -= 1) {
        const at = random(next.length + 1);
        next.splice(at, random(3), ...Array.from({ length: random(3) }, () => who + random(3)));
      }
      return next;
    };
    for (let round = 0; round < 3_000; round += 1) {
      const lines = Array.from({ length: random(12) }, () => "abc"[random(3)]!);
      const [text, mine, theirs] = [lines, edit(lines, "m"), edit(lines, "t")].map((all) =>
        all.join("\n"),
      ) as [string, string, string];
      const both = mergeFileEdits(text, mine, theirs);
      const kept = mergeFileEdits(text, mine, theirs, { keepMine: true });
      const own = (value: string) => value.split("\n").filter((line) => line.startsWith("m"));
      const other = (value: string) => value.split("\n").filter((line) => line.startsWith("t"));
      expect([text, mine, theirs, own(kept)]).toEqual([text, mine, theirs, own(mine)]);
      if (both === null) continue;
      expect([text, mine, theirs, both]).toEqual([text, mine, theirs, kept]);
      expect([text, mine, theirs, other(both)]).toEqual([text, mine, theirs, other(theirs)]);
    }
  });

  it("stays quick for a long file rewritten in many places", () => {
    const lines = Array.from({ length: 20_000 }, (_, index) => `line ${index % 700}`);
    const mine = lines.with(10_020, "mine").join("\n");
    const theirs = lines.map((line, index) => (index % 40 === 0 ? `${line}!` : line)).join("\n");
    const both = mergeFileEdits(lines.join("\n"), mine, theirs)!.split("\n");
    expect(both[10_020]).toBe("mine");
    expect(both.filter((line) => line.endsWith("!"))).toHaveLength(500);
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
