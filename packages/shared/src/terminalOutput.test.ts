import { describe, expect, it } from "vite-plus/test";

import {
  appendTerminalOutput,
  EMPTY_TERMINAL_OUTPUT,
  normalizeTerminalOutput,
  TERMINAL_OUTPUT_TAIL_CHARS,
  TERMINAL_PALETTES,
  terminalOutputPlainText,
  terminalOutputResumeText,
  terminalOutputSpans,
  terminalOutputTail,
  type TerminalOutputState,
} from "./terminalOutput.ts";
import { startCpuTimer } from "./testing/cpuTime.ts";

function feed(chunks: ReadonlyArray<string>, maxChars?: number): TerminalOutputState {
  return chunks.reduce(
    (state, chunk) => appendTerminalOutput(state, chunk, maxChars),
    EMPTY_TERMINAL_OUTPUT,
  );
}

const plain = (input: string) => terminalOutputPlainText(normalizeTerminalOutput(input).text);

describe("appendTerminalOutput", () => {
  it("omits split PTY size changes from timeline and search text", () => {
    const raw = "before\x1b]7770;100;24\x07after";
    for (let cut = 0; cut <= raw.length; cut++) {
      expect(terminalOutputPlainText(feed([raw.slice(0, cut), raw.slice(cut)]).text)).toBe(
        "beforeafter",
      );
    }
  });

  it("keeps colours as canonical codes that reset at each line end", () => {
    expect(normalizeTerminalOutput("\u001b[1;32mPASS\u001b[0m ok\u001b]0;title\u0007\n").text).toBe(
      "\u001b[0;1;32mPASS\u001b[0m ok\n",
    );
    // A colour left on across a newline is restated on the next line.
    expect(normalizeTerminalOutput("\u001b[31mone\ntwo").text).toBe(
      "\u001b[0;31mone\u001b[0m\n\u001b[0;31mtwo\u001b[0m",
    );
  });

  it("keeps only the latest frame of a carriage-return progress bar", () => {
    expect(feed(["[1/3]", "\r[2/3]", "\r[3/3] done\nnext"]).text).toBe("[3/3] done\nnext");
  });

  it.each([
    ["lint:   FAIL\r\tPASS\tok", "lint:   PASS\tok"],
    ["lint:\tFAIL\r\tPASS", "lint:\tPASS"],
    ["x\tissue   FAIL\r\t\tPASS", "x\tissue   PASS"],
    ["old\rnew\tend", "new\tend"],
    ["old\rx\tend", "xld     end"],
    ["\u001b[31mtest\u001b[0m    FAIL\r\tPASS", "\u001b[0;31mtest\u001b[0m    PASS"],
    ["one\tfield\r\ntwo\tfield\r\r\n", "one\tfield\ntwo\tfield\n"],
    // A first field that grows takes blanks of the tab behind it, not the next field.
    ["9%\t1 MB\tdisk\r100%\t120 MB\tdisk", "100%    120 MB  disk"],
    ["10%\tdisk\r9%\tdisk", "9%%\tdisk"],
    ["1234567\tab\r12345678\tab", "12345678ab      ab"],
    ["a\tb\r\u001b[4X", "        b"],
    ["a\tbc\u001b[2D\u001b7\r12\u001b8X", "12      Xc"],
  ])("moves to the next field during a tabbed redraw of %j", (input, expected) => {
    for (let cut = 0; cut <= input.length; cut++) {
      const state = feed([input.slice(0, cut)]);
      const rest = input.slice(cut);
      expect(appendTerminalOutput(state, rest).text).toBe(expected);
      expect(feed([terminalOutputResumeText(state), rest]).text).toBe(expected);
    }
  });

  it("redraws very long tabbed lines without reading them again for every tab", () => {
    const row = Array.from({ length: 7_000 }, (_, field) => `field${field % 100}`).join("\t");
    const elapsed = startCpuTimer();
    expect(feed(Array.from({ length: 20 }, () => `${row}\r`)).text).toBe(row);
    expect(elapsed()).toBeLessThan(500);
  });

  it("redraws several lines in place when the cursor moves up", () => {
    // docker pull / pnpm style: print two bars, move up two lines, redraw both.
    const frames = [
      "layer a: 10%\nlayer b: 10%\n",
      "\u001b[2A\u001b[2Klayer a: 60%\n\u001b[2Klayer b: 40%\n",
      "\u001b[2A\u001b[2Klayer a: done\n\u001b[2Klayer b: done\n",
    ];
    expect(feed(frames).text).toBe("layer a: done\nlayer b: done\n");
  });

  it("erases from the cursor to the end of the screen", () => {
    // log-update style: move up, clear everything below, print the new frame.
    expect(plain("status 1\ndetail 1\n\u001b[2A\u001b[Jstatus 2\n")).toBe("status 2\n");
  });

  it("overwrites in place like a terminal: carriage return, backspace, columns", () => {
    expect(plain("progress 100%\rdone\u001b[K")).toBe("done");
    expect(plain("abc\b\bX")).toBe("aXc");
    expect(plain("12345\u001b[3GX")).toBe("12X45");
  });

  it("erases the old status without moving the cursor or clearing the next field", () => {
    const input = "\u001b[31mFAIL\u001b[0m | test\r\u001b[4XOK";
    for (let cut = 0; cut <= input.length; cut++) {
      const state = feed([input.slice(0, cut)]);
      const rest = input.slice(cut);
      expect(appendTerminalOutput(state, rest).text).toBe("OK   | test");
      expect(feed([terminalOutputResumeText(state), rest]).text).toBe("OK   | test");
    }
  });

  it("limits erased characters to the existing line, defaulting to one", () => {
    expect(plain("12345\r\u001b[X\u001b[2G\u001b[0X")).toBe("  345");
    expect(plain("abc\r\u001b[999999999X")).toBe("   ");
    expect(plain("abc\u001b[8G\u001b[5X")).toBe("abc");
  });

  it("leaves a blank where half of an emoji was overwritten or erased", () => {
    expect(normalizeTerminalOutput("🚀 building\rx").text).toBe("x  building");
    expect(normalizeTerminalOutput("ab🚀\r\u001b[3C\u001b[K").text).toBe("ab ");
    // An emoji whose halves arrive in two chunks is whole again.
    expect(feed(["12345\r\ud83d", "\ude80"]).text).toBe("🚀345");
    // Also for a viewer that joins between the two.
    const half = appendTerminalOutput(EMPTY_TERMINAL_OUTPUT, "\n\u001b7\u001b[A\u001b[J\ud83d");
    expect(feed([terminalOutputResumeText(half), "\ude80"]).text).toBe("🚀");
  });

  it("does not take a program's keyboard mode ending for a cursor restore", () => {
    expect(normalizeTerminalOutput("\u001b7one\ntwo\u001b[<u three").text).toBe("one\ntwo three");
  });

  it("treats CRLF as one newline even when the pair is split across chunks", () => {
    const state = feed(["one\r", "\ntwo\r\n"]);
    expect(state.text).toBe("one\ntwo\n");
    expect(state.pending).toBe("");
  });

  it("holds an escape sequence split across chunks until it finishes", () => {
    const first = appendTerminalOutput(EMPTY_TERMINAL_OUTPUT, "red: \u001b[3");
    expect(first.text).toBe("red: ");
    expect(feed(["red: \u001b[3", "1mR\u001b[0m"]).text).toBe("red: \u001b[0;31mR\u001b[0m");
  });

  it("drops binary control bytes but keeps tabs and replacement characters", () => {
    expect(normalizeTerminalOutput("a\u0000b\u0007\tc�\u0090d").text).toBe("ab\tc�d");
  });

  it.each(["\u001b[3", "\u001b]0;title"])(
    "keeps output after CAN or SUB cancels %j, wherever the chunk splits",
    (sequence) => {
      for (const cancel of ["\u0018", "\u001a"]) {
        const input = `before${sequence}${cancel}Ready`;
        for (let cut = 0; cut <= input.length; cut += 1) {
          expect(feed([input.slice(0, cut), input.slice(cut)]).text).toBe("beforeReady");
        }
      }
    },
  );

  it("keeps a bounded tail that starts on a fresh line", () => {
    const lines = Array.from({ length: 2_000 }, (_, index) => `line ${index}`).join("\n");
    const state = feed([lines], 1_000);
    expect(state.truncated).toBe(true);
    expect(state.text.length).toBeLessThanOrEqual(1_000);
    expect(state.text.startsWith("line ")).toBe(true);
    expect(state.text.endsWith("line 1999")).toBe(true);
    // A newline a quarter of the budget past the cut is too far to start on.
    expect(feed(["abcdefgh\nij\nklmnop"], 8).text).toBe("klmnop");
    expect(feed(["abcdefgh\nijk\nlmnop"], 8).text).toBe("jk\nlmnop");
  });

  it("stays bounded across many appends of huge output, including one endless line", () => {
    let state = EMPTY_TERMINAL_OUTPUT;
    for (let index = 0; index < 5_000; index += 1) {
      state = appendTerminalOutput(state, "y\n".repeat(200), 4_096);
    }
    expect(state.text.length).toBeLessThanOrEqual(4_096);
    expect(state.truncated).toBe(true);
    for (let index = 0; index < 1_000; index += 1) {
      state = appendTerminalOutput(state, ".".repeat(100), 4_096);
    }
    expect(state.text.length).toBeLessThanOrEqual(4_096);
    expect(state.text.endsWith(".")).toBe(true);
  });

  it("hides a long string sequence's payload however it is split into chunks", () => {
    const input = `a\u001b]0;${"t".repeat(100)}\u0007b`;
    expect(feed([input]).text).toBe("ab");
    expect(feed(["a\u001b]0;", "t".repeat(100), "\u0007b"]).text).toBe("ab");
    expect(feed([`a\u001b]0;${"t".repeat(80)}`, "\u001b", "\\b"]).text).toBe("ab");
  });

  it("hides an SOS string sequence and its payload", () => {
    expect(normalizeTerminalOutput("a\u001bXhidden \u001b\\b").text).toBe("ab");
  });

  it("drops an escape sequence that never terminates and resumes after it", () => {
    expect(feed(["ok\u001b]", "x".repeat(200), "\nafter"]).text).toBe("ok\nafter");
    for (const input of ["a\u001b[1;\u001b[32mb\u001b[0m", "a\u001b[\u001b[32mb"]) {
      const expected = "a\u001b[0;32mb\u001b[0m";
      expect(normalizeTerminalOutput(input).text).toBe(expected);
      for (let cut = 1; cut < input.length; cut += 1) {
        expect(feed([input.slice(0, cut), input.slice(cut)]).text).toBe(expected);
      }
    }
  });

  it("consumes an escape followed by an emoji whole, however it is split", () => {
    for (const [input, expected] of [
      ["a\u001b😀b", "ab"],
      ["a\u001b\ud83dX", "aX"],
    ] as const) {
      expect(normalizeTerminalOutput(input).text).toBe(expected);
      for (let cut = 1; cut < input.length; cut += 1) {
        expect(feed([input.slice(0, cut), input.slice(cut)]).text).toBe(expected);
      }
    }
  });
});

describe("appendTerminalOutput edge cases from review", () => {
  it("reads colon-form true colour with or without a colour-space id", () => {
    const red = normalizeTerminalOutput("\u001b[38:2::255:0:0mR").text;
    expect(red).toBe("\u001b[0;38;2;255;0;0mR\u001b[0m");
    expect(normalizeTerminalOutput("\u001b[38:2:0:255:0:0mR").text).toBe(red);
  });

  it("reads curly underlines and underline colours without touching the text's own style", () => {
    const shown = (codes: string) => normalizeTerminalOutput(`\u001b[31m\u001b[${codes}mR`).text;
    expect(shown("4:3")).toBe("\u001b[0;4;31mR\u001b[0m");
    expect(shown("4;4:0")).toBe("\u001b[0;31mR\u001b[0m");
    for (const color of ["58;2;255;0;0", "58;5;1", "58:2::255:0:0", "58:5:1"]) {
      expect(shown(color)).toBe("\u001b[0;31mR\u001b[0m");
    }
  });

  it("clears only scrollback on ESC[3J", () => {
    const lines = Array.from({ length: 70 }, (_, index) => `line ${index}`).join("\n");
    const state = feed([lines, "\u001b[3J"]);
    expect(state.text.startsWith("line 6\n")).toBe(true);
    expect(state.text.endsWith("line 69")).toBe(true);
    expect(state.truncated).toBe(true);
  });

  it("keeps the whole window within the tail when every line is long", () => {
    const long = `${"x".repeat(900)}\n`;
    const state = feed([long.repeat(64)], 4_096);
    const windowChars = state.screen.lines.reduce(
      (total, line) => total + line.reduce((sum, run) => sum + run.text.length, 0),
      0,
    );
    expect(windowChars).toBeLessThanOrEqual(4_096);
    expect(state.text.length).toBeLessThanOrEqual(4_096);
  });

  it("bounds long lines below a cursor that moved up", () => {
    const long = `${"x".repeat(900)}\n`;
    const state = feed([long.repeat(63), "\u001b[63A"], 4_096);
    const windowChars = state.screen.lines.reduce(
      (total, line) => total + line.reduce((sum, run) => sum + run.text.length, 0),
      0,
    );
    expect(windowChars).toBeLessThanOrEqual(2 * 4_096);
  });
});

describe("appendTerminalOutput with a program that draws a screen", () => {
  // `watch -n1 'date +%s; echo hi'` as it writes to a pipe.
  const watch = [
    "\u001b[?1049h\u001b[22;0;0t\u001b[1;24r\u001b(B\u001b[m\u001b[H\u001b[2J",
    "Every 1.0s: date\u001b[1;30Hhost: 14:57:37",
    "\u001b[3;1H1798228657\r\u001b[4dhi\u001b[24;80H\u001b(B\u001b[m",
    "\u001b[1;43H8\u001b[3;10H8\u001b[24;80H\u001b(B\u001b[m",
  ].join("");
  const frame = "Every 1.0s: date             host: 14:57:38\n\n1798228658\nhi";

  it("keeps the header and every row where the program put it", () => {
    expect(normalizeTerminalOutput(watch).text).toBe(frame);
  });

  it("goes on below the last picture once the program has ended", () => {
    const ended = `${watch}\u001b[24;1H\u001b[?1049l\u001b[23;0;0t\r\u001b[?1l\u001b>done\n`;
    expect(normalizeTerminalOutput(ended).text).toBe(`${frame}\ndone\n`);
  });

  it("keeps a cursor on a row without text through a split and a resync", () => {
    const rest = "status\u001b[A\u001b[1Gup\u001b[Kx\n";
    const whole = appendTerminalOutput(EMPTY_TERMINAL_OUTPUT, watch + rest);
    const held = appendTerminalOutput(EMPTY_TERMINAL_OUTPUT, watch);
    expect(appendTerminalOutput(held, rest).text).toBe(whole.text);
    const resumed = appendTerminalOutput(EMPTY_TERMINAL_OUTPUT, terminalOutputResumeText(held));
    expect(appendTerminalOutput(resumed, rest)).toEqual(whole);
  });

  it("erases on a row without text without changing the rows above", () => {
    expect(normalizeTerminalOutput("a\nb\u001b[9;1H\u001b[K\u001b[J").text).toBe("a\nb");
    expect(normalizeTerminalOutput("a\nb\u001b[9;1H\u001b[1J").text).toBe("\n");
  });

  it("takes a jump far down as the last line", () => {
    expect(normalizeTerminalOutput("a\nb\u001b[999;999H\u001b[1GB").text).toBe("a\nB");
  });
});

describe("appendTerminalOutput under adversarial output", () => {
  it("gives the same result however the output is split into chunks", () => {
    const input =
      "abcdef\rX\u001b[31mred\u001b[0m\nnext line\r\u001b[2Kdone\n" +
      "\u001b[1;31mbold red\u001b[mplain\u001b[38:2::12:34:56mrgb\u001b[0m\n" +
      "\u001b[1;31mbold red again\u001b[mplain again\u001b[38:2::12:34:56mrgb again\u001b[0m";
    for (const maxChars of [3, 1_024]) {
      const whole = feed([input], maxChars).text;
      for (let cut = 1; cut < input.length; cut += 1) {
        expect(feed([input.slice(0, cut), input.slice(cut)], maxChars).text).toBe(whole);
      }
    }
    expect(feed(["abcdef", "\rX"], 3).text).toBe(feed(["abcdef\rX"], 3).text);
  });

  it("handles a colour change on every character in linear time", () => {
    const chunk = Array.from({ length: 200_000 }, (_, index) =>
      index % 2 === 0 ? "\u001b[31mx" : "\u001b[32my",
    ).join("");
    const spent = startCpuTimer();
    const state = appendTerminalOutput(EMPTY_TERMINAL_OUTPUT, chunk);
    expect(spent()).toBeLessThan(2_000);
    expect(terminalOutputPlainText(state.text).length).toBeLessThanOrEqual(64 * 1024);
  });

  it("keeps scrollback bounded while a single huge chunk scrolls", () => {
    const state = appendTerminalOutput(
      EMPTY_TERMINAL_OUTPUT,
      "line of log output\n".repeat(200_000),
      4_096,
    );
    expect(state.screen.settled.length).toBeLessThanOrEqual(2 * 4_096);
    expect(state.truncated).toBe(true);
  });

  it("keeps up with short log lines and lets a later chunk redraw their tail", () => {
    const chunk = "build ok\n".repeat(100_000);
    let state = EMPTY_TERMINAL_OUTPUT;
    const spent = startCpuTimer();
    for (let i = 0; i < 4; i++) state = appendTerminalOutput(state, chunk);
    expect(spent()).toBeLessThan(200);
    const updated = appendTerminalOutput(state, "\u001b[A\u001b[7G\u001b[32mOK");
    expect(terminalOutputPlainText(updated.text).endsWith("build ok\nbuild OK\n")).toBe(true);
    expect(state.text.endsWith("build ok\nbuild ok\n")).toBe(true);
  });
});

describe("terminalOutputResumeText", () => {
  it("lets a viewer that starts from it apply later chunks exactly as the source does", () => {
    // Mid-redraw: cursor two lines up, a colour on, and half an escape pending.
    const chunks = [
      "a: 1%\nb: 1%\n",
      "\u001b[2A\u001b[2K\u001b[33ma: 5",
      "0%\u001b[0",
      "m\n\u001b[2Kb: 50%\n",
    ];
    const source = feed(chunks.slice(0, 3));
    const viewer = appendTerminalOutput(
      appendTerminalOutput(EMPTY_TERMINAL_OUTPUT, terminalOutputResumeText(source)),
      chunks[3]!,
    );
    expect(viewer.text).toBe(feed(chunks).text);
    expect(terminalOutputPlainText(viewer.text)).toBe("a: 50%\nb: 50%\n");
  });
});

describe("terminalOutputResumeText with a saved cursor or trimmed output", () => {
  it("restores a cursor saved before the resync", () => {
    const source = feed(["abc\u001b7def"]);
    const viewer = appendTerminalOutput(
      appendTerminalOutput(EMPTY_TERMINAL_OUTPUT, terminalOutputResumeText(source)),
      "\u001b8X",
    );
    expect(viewer.text).toBe("abcXef");
  });

  it("restores a cursor saved on a row erased before the resync", () => {
    for (const [prefix, next, expected] of [
      ["\n\u001b7\u001b[A\u001b[J", "A\nB\u001b8Z", "A\nZ"],
      [
        "hello\n\n  \u001b7\u001b[2A\u001b[6G\u001b[J\u001b[2G",
        "X\n\n1234\u001b8Z",
        "hXllo\n\n12Z4",
      ],
      ["\u0301\n\u001b7\u001b[A\u001b[2G\u001b[J", "\nB\u001b8Z", "\u0301\nZ"],
      [
        `Build started\n${"working\n".repeat(63)}\u001b7\u001b[63A\u001b[J`,
        `A${"\n".repeat(63)}B\u001b8Z`,
        `Build started\nA${"\n".repeat(63)}Z`,
      ],
    ] as const) {
      const source = feed([prefix]);
      const viewer = feed([terminalOutputResumeText(source)]);
      expect(viewer.text).toBe(source.text);
      expect(appendTerminalOutput(viewer, next).text).toBe(appendTerminalOutput(source, next).text);
      expect(appendTerminalOutput(viewer, next).text).toBe(expected);
    }
  });

  it("stays on the right line when early output was trimmed away", () => {
    const lines = Array.from({ length: 40 }, (_, index) => `line ${index}`).join("\n");
    const source = feed([lines, "\u001b[1A\rLINE"], 120);
    const viewer = appendTerminalOutput(
      appendTerminalOutput(EMPTY_TERMINAL_OUTPUT, terminalOutputResumeText(source), 120),
      " edited",
      120,
    );
    expect(viewer.text).toBe(appendTerminalOutput(source, " edited", 120).text);
  });

  it("keeps scrollback when a redraw after a cleared screen moves above the live window", () => {
    const history = "Build started\n";
    const source = feed([history + "working\n".repeat(63), "\u001b[2J", "Progress: 10%"]);
    const redraw = "\u001b[1A\r\u001b[2KProgress: 20%";
    expect(feed([terminalOutputResumeText(source), redraw]).text).toBe(history + "Progress: 20%");
  });

  it("recovers scrollback hidden by a full output tail once a redraw shortens it", () => {
    const history = "Build started\n";
    const progress = "x".repeat(TERMINAL_OUTPUT_TAIL_CHARS);
    const source = feed([history + "working\n".repeat(63) + "\u001b[2J" + progress]);
    const viewer = feed([terminalOutputResumeText(source)]);
    expect(viewer.text).toBe(progress);
    const redraw = "\r\u001b[2KProgress: done";
    expect(appendTerminalOutput(viewer, redraw).text).toBe(history + "Progress: done");
  });

  it("survives a huge cursor move without throwing", () => {
    expect(() => normalizeTerminalOutput("a\u001b[999999999999Cb")).not.toThrow();
  });
});

describe("terminalOutputTail", () => {
  it("never begins on a lone low surrogate", () => {
    const text = `${"a".repeat(10)}😀${"b".repeat(4)}`;
    const tail = terminalOutputTail(text, 5);
    expect(tail.text).toBe("bbbb");
  });

  it("never splits a colour code and keeps the colour in force when cutting a line", () => {
    const text = `\u001b[0;32m${"g".repeat(100)}\u001b[0m`;
    const cut = terminalOutputTail(text, 10).text;
    expect(cut.startsWith("\u001b[0;32m")).toBe(true);
    expect(terminalOutputPlainText(cut)).toMatch(/^g+$/u);
  });
});

describe("terminalOutputSpans", () => {
  it("resolves standard, 256-colour and true-colour codes against the palette", () => {
    const text = normalizeTerminalOutput(
      "\u001b[31mred\u001b[0m \u001b[1;38;5;196mhot\u001b[0m \u001b[38;2;1;2;3mrgb\u001b[0m",
    ).text;
    expect(terminalOutputSpans(text, TERMINAL_PALETTES.dark)).toEqual([
      { text: "red", style: { color: TERMINAL_PALETTES.dark[1] } },
      { text: " ", style: null },
      { text: "hot", style: { color: "rgb(255,0,0)", fontWeight: "600" } },
      { text: " ", style: null },
      { text: "rgb", style: { color: "rgb(1,2,3)" } },
    ]);
  });

  it("keeps text on a coloured background readable on either palette", () => {
    // "PASS" badge: black on green; "FAIL" badge: grey-white on red.
    const text = normalizeTerminalOutput(
      "\u001b[30;42m PASS \u001b[0m\u001b[1;37;41m FAIL \u001b[0m",
    ).text;
    for (const palette of [TERMINAL_PALETTES.light, TERMINAL_PALETTES.dark]) {
      for (const span of terminalOutputSpans(text, palette)) {
        expect(span.style?.color === undefined).toBe(false);
      }
    }
    const [pass, fail] = terminalOutputSpans(text, TERMINAL_PALETTES.light);
    expect(pass?.style?.color).toBe("#ffffff");
    expect(fail?.style?.color).toBe("#ffffff");
  });

  it("dims the text on a coloured background, not the background", () => {
    const styled = (sequence: string) =>
      terminalOutputSpans(
        normalizeTerminalOutput(`\u001b[${sequence}m skip \u001b[0m`).text,
        TERMINAL_PALETTES.dark,
      )[0]?.style;
    const { dimmed, plain } = { dimmed: styled("2;97;44"), plain: styled("97;44") };
    expect(dimmed?.backgroundColor).toBe(plain?.backgroundColor);
    expect(dimmed?.opacity).toBeUndefined();
    expect(dimmed?.color).toMatch(/^rgba\(\d+,\d+,\d+,0\.65\)$/u);
    expect(styled("2")?.opacity).toBe(0.65);
  });

  it("collapses the rest into plain text past the span limit", () => {
    const text = normalizeTerminalOutput("\u001b[31mx\u001b[32my".repeat(50)).text;
    const spans = terminalOutputSpans(text, TERMINAL_PALETTES.light, 10);
    expect(spans.length).toBe(11);
    expect(spans.at(-1)?.style).toBeNull();
    expect(spans.map((span) => span.text).join("")).toBe("xy".repeat(50));
  });
});
