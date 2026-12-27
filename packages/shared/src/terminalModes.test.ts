import { describe, expect, it } from "vite-plus/test";

import { lacksStartOfFullScreen, terminalModesAfter } from "./terminalModes.ts";

describe("lacksStartOfFullScreen", () => {
  const start = "prompt % \u001b[>1u\u001b[?2004h\u001b[?1049h\u001b[>5u";
  it.each([
    ["kept from its start", start + "program", false],
    ["whose start is gone", terminalModesAfter(start) + "program", true],
    ["that has ended", terminalModesAfter(start) + "program\u001b[?1049lprompt % ", false],
    ["that ended before what is kept", terminalModesAfter(start + "\u001b[?1049l") + "one", false],
    ["that was never there", "one\r\ntwo", false],
  ])("knows a program %s", (_name, output, lacks) => {
    expect(lacksStartOfFullScreen(output)).toBe(lacks);
  });
});

describe("terminalModesAfter", () => {
  it.each([
    ["plain words", "one\r\ntwo\u001b[31mred\u001b[0m", ""],
    ["a prompt that takes pastes", "\u001b[?2004hprompt % ", "\u001b[?2004h"],
    ["several modes at once", "\u001b[?1;1006h", "\u001b[?1h\u001b[?1006h"],
    ["a mode that was switched off again", "\u001b[?2004hx\u001b[?2004l", "\u001b[?2004l"],
    ["the second screen", "shell\u001b[?1049hprogram", "\u001b[?1049h"],
    ["a program that has ended", "\u001b[?1049hprogram\u001b[?1049l", ""],
    [
      "key levels of each screen",
      "\u001b[>1u\u001b[?1049h\u001b[>5u\u001b[>7u\u001b[<u",
      "\u001b[>1u\u001b[?1049h\u001b[>5u",
    ],
    ["changed key flags", "\u001b[=1u\u001b[=4;2u\u001b[=1;3u", "\u001b[=4u"],
    ["the number pad", "\u001b=", "\u001b[?66h"],
    ["other key formats", "\u001b[>4;2m", "\u001b[>4;2m"],
    ["other key formats, off", "\u001b[>4;2m\u001b[>4;0m\u001b[>4;1m\u001b[>4m", ""],
    ["a full reset", "\u001b[?1049h\u001b[?2004h\u001b[>1u\u001bc", ""],
    ["the start of a sequence", "text\u001b[?20", "\u001b[?20"],
  ])("knows %s", (_name, text, modes) => {
    expect(terminalModesAfter(text)).toBe(modes);
  });

  it("keeps the last valid grid across every cut, resets and full-screen switches", () => {
    const mark = "\x1b]7770;1000;500\x07";
    const start = "\x1b]7770;80;24\x07first" + mark + "\x1bc\x1b[?1049h\x1b[?2004h";
    const output = start + "\x1b]7770;1;24\x07\x1b]7770;99;1001\x07\x1b]7770;2;501\x07last";
    const expected = mark + "\x1b[?1049h\x1b[?2004h";
    for (let cut = 0; cut <= output.length; cut++) {
      expect(terminalModesAfter(output.slice(cut), terminalModesAfter(output.slice(0, cut)))).toBe(
        expected,
      );
    }
    expect(lacksStartOfFullScreen(expected + "last")).toBe(true);
    expect(lacksStartOfFullScreen(start + "last")).toBe(false);
  });

  it("gives the same answer wherever the output is cut", () => {
    const pieces = [
      "words",
      "\r\n",
      "\u001b[31m",
      "\u001b[?1049h",
      "\u001b[?1049l",
      "\u001b[?47h",
      "\u001b[?2004h",
      "\u001b[?2004l",
      "\u001b[?1000;1006h",
      "\u001b[?1002l",
      "\u001b[?25l",
      "\u001b[>1u",
      "\u001b[>5u",
      "\u001b[<u",
      "\u001b[<2u",
      "\u001b[=3;2u",
      "\u001b=",
      "\u001b>",
      "\u001b[>4;2m",
      "\u001b[>4m",
      "\u001bc",
    ];
    let seed = 7;
    const below = (limit: number) => {
      seed = (seed * 48_271) % 2_147_483_647;
      return seed % limit;
    };
    for (let round = 0; round < 400; round += 1) {
      const text = Array.from({ length: 1 + below(24) }, () => pieces[below(pieces.length)]).join(
        "",
      );
      const whole = terminalModesAfter(text);
      const cuts = [below(text.length + 1), below(text.length + 1)].sort((a, b) => a - b);
      const parts = [text.slice(0, cuts[0]), text.slice(cuts[0], cuts[1]), text.slice(cuts[1])];
      expect(parts.reduce((modes, part) => terminalModesAfter(part, modes), "")).toBe(whole);
    }
  });

  it("stays short after random bytes", () => {
    const text = Array.from({ length: 5_000 }, (_, mode) => `\u001b[?${mode}h`).join("");
    expect(terminalModesAfter(text).length).toBeLessThan(1_000);
  });
});
