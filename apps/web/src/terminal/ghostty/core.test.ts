import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
  applyTerminalAttachStreamEvent,
  DEFAULT_MAX_TERMINAL_BUFFER_BYTES,
  INITIAL_TERMINAL_OUTPUT_CURSOR,
  nextTerminalAttachSeedState,
  readTerminalOutputUpdate,
  terminalOutputText,
  type TerminalBufferState,
} from "@t3tools/client-runtime/state/terminal";

import {
  terminalPromptNavigationData,
  writeTerminalOutputUpdate,
} from "../../components/ThreadTerminalDrawer";
import { GHOSTTY_CELL_WIDE, GhosttyTerminalCore, ghosttyCellText } from "./core";

vi.mock("./vendor/ghostty-vt.wasm?url", async () => ({
  default: (await import("./vendor/ghostty-vt.wasm?inline")).default,
}));
vi.mock("./vendor/ghostty-write-pty.wasm?url&no-inline", async () => ({
  default: (await import("./vendor/ghostty-write-pty.wasm?inline")).default,
}));

function codepointView(codepoints: ReadonlyArray<number>): DataView {
  const view = new DataView(new ArrayBuffer(codepoints.length * 4));
  codepoints.forEach((codepoint, index) => view.setUint32(index * 4, codepoint, true));
  return view;
}

describe("ghosttyCellText", () => {
  it("converts oversized grapheme clusters without hitting engine spread limits", () => {
    // A program printing one base character followed by a huge run of
    // combining marks packs the whole cluster into one cell; spreading that
    // many arguments into String.fromCodePoint once overflows the call stack.
    const graphemeLength = 130_000;
    const view = new DataView(new ArrayBuffer(graphemeLength * 4));
    for (let index = 0; index < graphemeLength; index += 1) {
      view.setUint32(index * 4, index === 0 ? "a".codePointAt(0)! : 0x301, true);
    }
    const text = ghosttyCellText(view, graphemeLength);
    expect(text.length).toBe(graphemeLength);
    expect(text.codePointAt(0)).toBe("a".codePointAt(0));
    expect(text.codePointAt(1)).toBe(0x301);
    expect(text.codePointAt(graphemeLength - 1)).toBe(0x301);
  });

  it("converts small clusters including astral codepoints", () => {
    const text = ghosttyCellText(codepointView([0x1f642, 0x20e3]), 2);
    expect([...text]).toEqual(["\u{1F642}", "\u{20E3}"]);
  });

  it("converts a single astral codepoint", () => {
    expect(ghosttyCellText(codepointView([0x1f642]), 1)).toBe("🙂");
  });

  it("returns an empty string for empty cells", () => {
    expect(ghosttyCellText(codepointView([]), 0)).toBe("");
  });
});

describe("GhosttyTerminalCore snapshots", () => {
  const cores = new Set<GhosttyTerminalCore>();

  async function createCore(onData: (data: string) => void = () => {}, cols = 12, rows = 3) {
    const core = await GhosttyTerminalCore.create(
      cols,
      rows,
      8,
      16,
      {
        foreground: { r: 255, g: 255, b: 255 },
        background: { r: 0, g: 0, b: 0 },
        cursor: { r: 255, g: 255, b: 255 },
      },
      onData,
    );
    cores.add(core);
    return core;
  }

  function createSession(history: string) {
    return applyTerminalAttachStreamEvent(nextTerminalAttachSeedState(), {
      type: "snapshot",
      snapshot: {
        threadId: "terminal-stream-test",
        terminalId: "term-1",
        cwd: "/repo",
        worktreePath: null,
        status: "running",
        pid: 123,
        history,
        exitCode: null,
        exitSignal: null,
        label: "Terminal",
        updatedAt: "2026-09-04T00:00:00.000Z",
      },
    });
  }

  function append(state: TerminalBufferState, data: string) {
    return applyTerminalAttachStreamEvent(state, {
      type: "output",
      threadId: "terminal-stream-test",
      terminalId: "term-1",
      data,
    });
  }

  afterEach(() => {
    for (const core of cores) core.dispose();
    cores.clear();
    vi.restoreAllMocks();
  });

  const grid = (cols: number, rows: number) => `\x1b]7770;${cols};${rows}\x07`;

  it("follows complete, bounded sizes across every split, with no text or replies on replay", async () => {
    const reply = vi.fn();
    const core = await createCore(reply, 40, 6);
    const mark = grid(21, 8);
    for (let cut = 0; cut <= mark.length; cut++) {
      core.resetAndWrite(grid(15, 5) + "before" + mark.slice(0, cut));
      core.write(mark.slice(cut) + "after");
      expect(core.snapshot()).toMatchObject({ cols: 21, rows: 8, cursorX: 11 });
      core.selectAll();
      expect(core.selectionText()).toBe("beforeafter");
    }
    for (const byte of new TextEncoder().encode(grid(23, 7))) core.write(Uint8Array.of(byte));
    core.write(grid(1, 7) + grid(3, 1001) + grid(0, 3) + grid(12345, 2));
    expect(core.snapshot()).toMatchObject({ cols: 23, rows: 7 });
    core.resetAndWrite(grid(1000, 2) + "\x1b[6n" + grid(2, 500) + grid(3, 501) + grid(4, 1000));
    expect(core.snapshot()).toMatchObject({ cols: 2, rows: 500 });
    expect(reply).not.toHaveBeenCalled();
    core.resetAndWrite("legacy");
    core.resize(41, 6, 8, 16);
    expect(core.snapshot()).toMatchObject({ cols: 41, rows: 6 });
  });

  it("tells a program its colors before the answers it asks for next, but not on replay", async () => {
    const replies: string[] = [];
    const core = await createCore((data) => replies.push(data), 40, 6);
    const ask = "\x1b]10;?\x07\x1b]11;?\x1b\\\x1b[?996n\x1b[c";
    const white = "rgb:ffff/ffff/ffff";
    const answer = `\x1b]10;${white}\x07\x1b]11;rgb:0000/0000/0000\x1b\\\x1b[?997;1n\x1b[?62;22c`;
    for (let cut = 0; cut <= ask.length; cut++) {
      core.write(ask.slice(0, cut));
      core.write(ask.slice(cut));
      expect(replies.splice(0).join("")).toBe(answer);
    }
    core.resetAndWrite(ask);
    expect(replies).toEqual([]);
    core.write("\x1b]11;#fafbfc\x07\x1b]11;?\x07");
    expect(replies).toEqual(["\x1b]11;rgb:fafa/fbfb/fcfc\x07"]);
  });

  it("tells a program that asked for it when the window turns light or dark", async () => {
    const replies: string[] = [];
    const core = await createCore((data) => replies.push(data), 40, 6);
    const [black, white] = [
      { r: 0, g: 0, b: 0 },
      { r: 255, g: 255, b: 255 },
    ];
    const light = { foreground: black, background: white, cursor: black };
    const dark = { foreground: white, background: black, cursor: white };
    core.setTheme(light);
    core.setTheme(dark);
    expect(replies).toEqual([]);
    core.write("\x1b[?2031h");
    core.setTheme(light);
    core.setTheme({ ...light, background: { r: 240, g: 240, b: 240 } });
    core.setTheme(dark);
    expect(replies).toEqual(["\x1b[?997;2n", "\x1b[?997;1n"]);
  });

  it("delivers the whole frame before a resize without reinterpreting shell-like cursor moves", async () => {
    const core = await createCore(undefined, 40, 10);
    core.write("header\r\n\x1b[?2004h$ foo1 \r\x1b[A\x1b[C\x1b[Kbar");
    expect(core.snapshot().rowData[0]?.text).toBe("hbar");
    core.resetAndWrite("\x1b[?2004h$ ");
    expect(core.snapshot().cursorX).toBe(2);
    core.write("foo \r");
    expect(core.snapshot().cursorX).toBe(0);
  });

  // Readline and ZLE count cursor-up moves at the old PTY width.
  it.each(["bash", "zsh"])(
    "keeps output above a wrapped %s prompt on resize and replay",
    async (shell) => {
      const prompt = "long-directory-name/next$ ";
      const output = "one\r\ntwo\r\nthree\r\n";
      const zle = "\x1b[0m\x1b[27m\x1b[24m\x1b[J";
      const initial =
        grid(12, 5) +
        output +
        (shell === "bash" ? `\x1b[?2004h${prompt}` : `\r${zle}${prompt}\x1b[K\x1b[?2004h`);
      const redraw = (up: number) =>
        shell === "bash"
          ? `\r\x1b[K\r${"\x1b[A\x1b[K\r".repeat(up)}${prompt}`
          : `\r\r${"\x1b[A".repeat(up)}${zle}${prompt}`;
      const core = await createCore(undefined, 12, 5);
      const check = () => {
        core.selectAll();
        expect(core.selectionText()).toBe("one\ntwo\nthree\n" + prompt.trimEnd());
        core.clearSelection();
      };
      core.write(initial);
      check();
      core.resize(50, 5, 8, 16);
      check();
      core.write(grid(50, 5) + redraw(2));
      check();
      core.resize(12, 5, 8, 16);
      for (const char of grid(12, 5) + redraw(0)) core.write(char);
      check();
      core.resize(50, 5, 8, 16);
      for (const char of grid(50, 5) + redraw(2)) core.write(char);
      check();
      core.resetAndWrite(
        initial + grid(50, 5) + redraw(2) + grid(12, 5) + redraw(0) + grid(50, 5) + redraw(2),
      );
      check();
    },
  );

  it("does not erase a previous prompt line or output between separate prompts", async () => {
    const core = await createCore(undefined, 40, 5);
    const zle = "\r\x1b[0m\x1b[27m\x1b[24m\x1b[J";
    core.write(zle + "$ first\r\noutput\r\n" + zle + "$ ");
    expect(core.snapshot().rowData.map((row) => row.text)).toEqual([
      "$ first",
      "output",
      "$",
      "",
      "",
    ]);

    const bash = grid(15, 5) + "\x1b[?2004hfirst line\r\nsecond line of prompt$ ";
    const redraw = "\r\x1b[K\r\x1b[A\x1b[K\rsecond line of prompt$ ";
    const expected = ["first line", "second line of prompt$", "", "", ""];
    core.resetAndWrite(bash + grid(40, 5) + redraw);
    expect(core.snapshot().rowData.map((row) => row.text)).toEqual(expected);
    const forced = bash.replace("prompt$", "\n\rprompt$") + grid(40, 5) + redraw;
    for (let cut = 0; cut <= forced.length; cut++) {
      core.resetAndWrite(forced.slice(0, cut));
      core.write(forced.slice(cut));
      expect(core.snapshot().rowData.map((row) => row.text)).toEqual(expected);
    }
  });

  it("keeps output that shared a row with the Readline prompt through two resizes", async () => {
    const core = await createCore(undefined, 40, 5);
    const prompt = "a long prompt$ ";
    const start = grid(40, 5) + "one\r\ntwo\r\nthree\r\nfour\r\nlast 3\x1b[?2004h" + prompt;
    const narrow = grid(10, 5) + "\r\x1b[K\r" + prompt;
    const wide = grid(40, 5) + "\r\x1b[K\r\x1b[A\x1b[K\r" + prompt;
    const check = () => {
      core.selectAll();
      expect(core.selectionText()).toBe("one\ntwo\nthree\nfour\nlast 3\na long prompt$");
      core.clearSelection();
    };
    core.resetAndWrite(start + narrow);
    check();
    for (const char of wide) core.write(char);
    check();
    core.resetAndWrite(start + narrow + wide);
    check();

    // If the prefix already forced a wrap, no extra row is needed. At
    // exactly ten columns the cursor still sits on the final character.
    for (const prefix of ["12345", "123456789", "1234567890", "123456789012345"]) {
      core.resetAndWrite(
        grid(10, 5) + "one\r\n" + prefix + "\x1b[?2004habcd$ " + grid(40, 5) + "\r\x1b[K\rabcd$ ",
      );
      core.selectAll();
      expect(core.selectionText()).toBe("one\n" + prefix + "\nabcd$");
      core.clearSelection();
    }
  });

  it.each(["readline", "zle"])(
    "reflows links above unfinished output twice in %s",
    async (editor) => {
      const core = await createCore(undefined, 20, 6);
      const links = Array.from({ length: 6 }, (_, i) => "https://example.org/path/" + i);
      const last = "123456789012345678界";
      const zle = "\r\x1b[0m\x1b[27m\x1b[24m\x1b[J";
      const prompt =
        editor === "zle" ? "%" + " ".repeat(19) + "\r " + zle + "$ \x1b[?2004h" : "\x1b[?2004h$ ";
      const redraw = editor === "zle" ? zle + "$ " : "\r\x1b[K\r$ ";
      const lines = links.map((link) => `\x1b]8;;${link}\x07${link}\x1b]8;;\x07\r\n`);
      core.write(grid(20, 6) + lines.join("") + last + prompt);
      for (const width of [10, 40, 16, 40]) {
        core.write(grid(width, 6) + redraw);
        core.selectAll();
        expect(core.selectionText()).toBe([...links, last, "$"].join("\n"));
        core.clearSelection();
        if (width === 40) {
          const index = core.snapshot().rowData.findIndex((row) => row.text === links.at(-1));
          expect(index).toBeGreaterThanOrEqual(0);
          expect(core.hyperlinkAt(23, index)).toBe(links.at(-1));
        }
      }
    },
  );

  it("gives a full-width prompt its own row even when it started mid-line", async () => {
    const core = await createCore(undefined, 10, 4);
    core.write(grid(10, 4) + "ready\x1b[?2004h1234567890" + grid(20, 4) + "\r\x1b[K\r1234567890");
    core.selectAll();
    expect(core.selectionText()).toBe("ready\n1234567890");
  });

  it("clears prompt rows with the default background and restores the prompt colour", async () => {
    const core = await createCore(undefined, 10, 6);
    core.write(grid(10, 6) + "\x1b[?2004h\x1b[44mlong prompt$ ");
    const blue = core.snapshot().rowData[0]!.cells[0]!.background;
    core.write(grid(30, 6) + "$");
    const { rowData, background } = core.snapshot();
    expect(blue).not.toEqual(background);
    expect(rowData[1]!.cells[0]!.background).toEqual(blue);
    for (const row of rowData) expect(row.cells[4]!.background).toEqual(background);
  });

  it("preserves the final line without a newline across the default zsh prompt", async () => {
    const core = await createCore(undefined, 16, 8);
    const marker = "\x1b[1m\x1b[7m%\x1b[27m\x1b[1m\x1b[0m";
    const redraw = "\r\r\x1b[0m\x1b[27m\x1b[24m\x1b[Jzz$ ";
    const prompt = marker + " ".repeat(15) + "\r " + redraw + "\x1b[K\x1b[?2004h";
    const history = grid(16, 8) + "head\r\nlast 3" + prompt;
    const check = () => {
      core.selectAll();
      expect(core.selectionText()).toBe("head\nlast 3%\nzz$");
      core.clearSelection();
    };
    core.write(history);
    core.resize(40, 8, 8, 16);
    core.write(grid(40, 8) + redraw);
    check();
    core.resetAndWrite(history + grid(40, 8) + redraw);
    check();
    core.resetAndWrite(history + "\x1b[?7l" + grid(40, 8) + redraw + "x".repeat(50));
    expect(core.snapshot()).toMatchObject({ cursorX: 39, cursorY: 2 });

    core.resize(10, 8, 8, 16);
    core.resetAndWrite("");
    for (const char of history) core.write(char);
    check();
    core.resetAndWrite(grid(16, 8) + "head\r\n" + prompt);
    expect(
      core
        .snapshot()
        .rowData.slice(0, 3)
        .map((row) => row.text),
    ).toEqual(["head", "zz$", ""]);
    core.resetAndWrite("");
    for (const char of grid(10, 8) + "1234567890" + prompt.replace(" ".repeat(15), " ".repeat(9)))
      core.write(char);
    core.resize(40, 8, 8, 16);
    core.write(grid(40, 8) + redraw);
    expect(
      core
        .snapshot()
        .rowData.slice(0, 2)
        .map((row) => row.text),
    ).toEqual(["1234567890", "zz$"]);
    core.resetAndWrite("head\r\n" + marker + "  ");
    core.write("body\r\n");
    expect(core.snapshot().rowData[1]?.text).toBe("%  body");
  });

  it("shows live zsh typing on a second terminal of a different width", async () => {
    const core = await createCore(undefined, 39, 6);
    const prompt = "\r\x1b[0m\x1b[27m\x1b[24m\x1b[JP$ \x1b[K\x1b[?2004h";
    const start = ": " + "x".repeat(19);
    // ZLE can send the simulated wrap, next key and redisplay independently.
    const middle = "b" + "c".repeat(23);
    const keys = [" \r\x1b[K", "b", "\r" + middle, " \r\x1b[K", "d", "\rde"];
    for (const width of [39, 25, 15, 24]) {
      for (const fragmented of [false, true]) {
        core.resize(width, 6, 8, 16);
        core.resetAndWrite(grid(24, 6) + "previous\r\n" + prompt);
        core.write(start);
        for (const packet of fragmented ? keys.join("") : keys) core.write(packet);
        core.selectAll();
        expect(core.selectionText()).toBe("previous\nP$ " + start + middle + "de");
        core.clearSelection();
      }
    }
    core.resetAndWrite(prompt + "command\r\n\x1b[?2004l\r");
    core.write("progress \r\x1b[Kb\rbc");
    expect(core.snapshot().rowData[1]?.text).toBe("bc");
  });

  it("keeps commands zsh wrapped at a different width before reattaching", async () => {
    const core = await createCore(undefined, 39, 6);
    const prompt = "\r\x1b[0m\x1b[27m\x1b[24m\x1b[JP$ \x1b[K\x1b[?2004h";
    const submit = "\x1b[?2004l\r\r\n";
    // Captured at 24 columns. ZLE forces a wrap, clears the space it
    // used for that, then redraws the first character of the next row.
    const start = ": " + "x".repeat(19);
    const echoes = [" \r\x1b[Kb\rbc", " \r\x1b[K\x1b[K", " \r\x1b[K界"];
    const history = echoes.map((echo) => prompt + start + echo + submit).join("") + prompt;
    for (const width of [39, 15, 24]) {
      core.resize(width, 8, 8, 16);
      core.resetAndWrite(grid(24, 8) + history);
      core.selectAll();
      expect(core.selectionText()).toBe(`P$ ${start}bc\nP$ ${start}\nP$ ${start}界\nP$`);
    }
    core.resetAndWrite("progress \r\x1b[Kb\rbc");
    expect(core.snapshot().rowData[0]?.text).toBe("bc");
  });

  it("keeps Bash commands submitted at the old right margin", async () => {
    const core = await createCore(undefined, 39, 6);
    const begin = grid(24, 6) + "previous\r\n\x1b[?2004h$ : " + "x".repeat(20);
    const next = "\r\n\x1b[?2004l\r\x1b[?2004h$ ";
    // At 24 columns Readline forces the cursor onto a new row, then
    // goes back up. Some commands also redraw their final character.
    for (const last of ["", "\x1b[C".repeat(23) + "\x1b[Kx"]) {
      const submit = "\x1b[A" + last + next;
      for (const width of [39, 16, 24]) {
        core.resize(width, 6, 8, 16);
        for (const packets of [
          [begin + " \r" + submit],
          [begin + " \r", submit],
          Array.from(begin + " \r" + submit),
        ]) {
          core.resetAndWrite("");
          for (const packet of packets) core.write(packet);
          core.resize(39, 6, 8, 16);
          core.selectAll();
          expect(core.selectionText()).toBe("previous\n$ : " + "x".repeat(20) + "\n$");
          core.clearSelection();
          core.resize(width, 6, 8, 16);
        }
      }
    }
  });

  it("shows the trailing space of a Bash prompt that crosses the right margin", async () => {
    const core = await createCore(undefined, 12, 5);
    core.write("\x1b[?2004h" + "p".repeat(11) + "$ ");
    expect(core.snapshot()).toMatchObject({ cursorX: 1, cursorY: 1 });
    core.write("abc\r\n\x1b[?2004l\r");
    expect(core.snapshot().rowData[1]?.text).toBe(" abc");
  });

  it("keeps a repeated Bash prompt with bracketed paste disabled", async () => {
    const core = await createCore(undefined, 12, 5);
    const prompt = "long-directory-name/next$ ";
    const initial = grid(12, 5) + "one\r\ntwo\r\nthree\r\n" + prompt;
    const redraw = "\r\x1b[K\r\x1b[A\x1b[K\r\x1b[A\x1b[K\r" + prompt;
    const expected = ["one", "two", "three", prompt.trimEnd(), ""];
    const check = () => {
      expect(core.snapshot().rowData.map((row) => row.text)).toEqual([...expected.slice(1), ""]);
      // Three output rows and three rows reserved for Readline in a
      // five-row PTY put the first row in scrollback until we scroll up.
      core.selectAll();
      expect(core.selectionText()).toBe(expected.slice(0, 4).join("\n"));
      core.clearSelection();
      core.scroll(-1);
      expect(core.snapshot().rowData.map((row) => row.text)).toEqual(expected);
      core.scrollToBottom();
    };
    core.write(initial);
    core.resize(50, 5, 8, 16);
    core.write(grid(50, 5) + redraw);
    check();
    const history =
      initial + grid(50, 5) + redraw + grid(12, 5) + "\r\x1b[K\r" + prompt + grid(50, 5) + redraw;
    core.resetAndWrite(history);
    check();
    core.resetAndWrite("");
    for (const char of history) core.write(char);
    check();
    // Where all six original rows fit, no scrolling is needed.
    core.resetAndWrite(grid(12, 6) + "one\r\ntwo\r\nthree\r\n" + prompt + grid(50, 6) + redraw);
    expect(core.snapshot().rowData.map((row) => row.text)).toEqual([...expected, ""]);
    // A screen program owns cursor moves even when it repeats the same words.
    core.resetAndWrite(grid(50, 5) + "\x1b[?1049hone\r\ntwo\r\nthree\r\n" + prompt + redraw);
    expect(core.snapshot().rowData[1]?.text).toBe(prompt.trimEnd());
  });

  it("keeps Node REPL output above a line it clears from column one on resize", async () => {
    const core = await createCore(undefined, 48, 10);
    const line = "> console.log('a fairly long text to test')";
    const output = "one\r\ntwo\r\nundefined\r\n";
    const paint = "\x1b[1G\x1b[0J" + line;
    const stream =
      grid(48, 10) +
      output +
      paint +
      grid(22, 10) +
      paint +
      "\x1b[22G" +
      grid(48, 10) +
      "\x1b[1A" +
      paint;
    const check = () => {
      core.selectAll();
      expect(core.selectionText()).toBe("one\ntwo\nundefined\n" + line);
      core.clearSelection();
    };
    core.resetAndWrite(stream.slice(0, stream.lastIndexOf(grid(48, 10))));
    check();
    core.resetAndWrite("");
    for (const byte of stream) core.write(byte);
    check();
    // A cursor-up at the top of the screen clamps to row zero.
    core.resetAndWrite(grid(15, 10) + paint + grid(48, 10) + "\x1b[2A" + paint);
    core.selectAll();
    expect(core.selectionText()).toBe(line);
  });

  it("leaves a one-line redraw after a width mark to Ghostty", async () => {
    const marked = await createCore(undefined, 40, 8);
    const plain = await createCore(undefined, 40, 8);
    for (const redraw of [
      "\r\x1b[K",
      "\x1b[1G\x1b[K",
      "\r\x1b[K\r",
      "\x1b[1G\x1b[2K",
      "\x1b[1G\x1b[0J",
    ]) {
      for (const [from, to] of [
        [40, 80],
        [80, 40],
      ] as const) {
        const before = "keep\r\nProgress: " + "=".repeat(45);
        const frame = (core: GhosttyTerminalCore) => {
          const { cursorX, cursorY, rowData } = core.snapshot();
          return [cursorX, cursorY, ...rowData.map((row) => row.text)];
        };
        for (const line of ["Progress: 60% [OK]", before.slice(6, 6 + to), "new".repeat(18)]) {
          plain.resize(from, 8, 8, 16);
          plain.resetAndWrite(before);
          plain.resize(to, 8, 8, 16);
          plain.write(redraw + line);
          marked.resetAndWrite(grid(from, 8) + before);
          for (const ch of grid(to, 8) + redraw + line) marked.write(ch);
          expect(frame(marked)).toEqual(frame(plain));
        }
      }
    }
  });

  it("reads a clicked wrapped line in scrollback without changing the selection", async () => {
    const core = await createCore(undefined, 12, 4);
    core.write("one\r\ntwo\r\n\x1b[31mbuild failed in 界\x1b[0m\r\nlast\r\nnext");
    core.scroll(-1);
    core.setSelection({ x: 0, y: 0 }, { x: 2, y: 0 });
    expect(core.selectionText()).toBe("two");
    const line = core.lineAt(3, 2);
    expect(line?.text).toBe("build failed in 界");
    expect(line?.range.start.y).toBe(2);
    expect(line?.range.end.y).toBe(3);
    expect(core.selectionText()).toBe("two");
  });

  it("exports the full rendered history without changing selection or scroll position", async () => {
    const core = await createCore(undefined, 18, 4);
    core.write("\x1b[31mFirst 界\x1b[0m\r\n" + "long".repeat(10) + "\r\nwork 0%\rwork 9%\r\nlast");
    core.scroll(-1);
    core.setSelection({ x: 0, y: 0 }, { x: 2, y: 0 });
    const selected = core.selectionText();
    const viewport = () => core.snapshot().rowData.map((row) => row.text);
    const before = viewport();
    expect(core.historyText()).toBe("First 界\n" + "long".repeat(10) + "\nwork 9%\nlast");
    expect(selected.length).toBeGreaterThan(0);
    expect(core.selectionText()).toBe(selected);
    expect(viewport()).toEqual(before);
    core.write("\x1b[?1049h\x1b[2J\x1b[Hother");
    expect(core.historyText()).toBe("other");
    core.write("\x1b[?1049l");
    expect(core.historyText()).toContain("First 界");
  });

  it("does not clear an unfinished line of ordinary output when changing widths", async () => {
    const core = await createCore(undefined, 24, 6);
    const first = "one\r\n" + "123456789".repeat(4);
    core.write(grid(24, 6) + first + grid(48, 6) + "\r");
    core.write("\nnext");
    core.selectAll();
    expect(core.selectionText()).toBe(first.replace("\r\n", "\n") + "\nnext");
  });

  it("uses the new prompt position after Ctrl+L", async () => {
    const core = await createCore(undefined, 12, 6);
    const prompt = "this-is-a-long-prompt$ ";
    core.write(grid(12, 6) + "one\r\ntwo\r\n\x1b[?2004h" + prompt);
    core.write("\x1b[H\x1b[2J" + prompt);
    core.resize(50, 6, 8, 16);
    core.write(grid(50, 6) + "\r\x1b[K\r\x1b[A\x1b[K\r" + prompt);
    expect(core.snapshot().rowData[0]?.text).toBe(prompt.trimEnd());
  });

  it("leaves cursor moves in programs and after a command alone", async () => {
    const core = await createCore(undefined, 40, 5);
    const redraw = "\r\x1b[K\r\x1b[A\x1b[K\rreplacement";
    core.write("\x1b[?2004h$ done\r\n\x1b[?2004l\rfirst\r\nsecond" + redraw);
    expect(core.snapshot().rowData[1]?.text).toBe("replacement");
    core.write("\x1b[?1049h\x1b[Hfirst\r\n\x1b[?2004hsecond" + redraw);
    expect(core.snapshot().rowData[0]?.text).toBe("replacement");
  });

  it.each([
    { name: "Option+Left", key: "ArrowLeft", altKey: true, prompt: "\x1bb", app: "\x1b[1;3D" },
    { name: "Cmd+Right", key: "ArrowRight", metaKey: true, prompt: "\x05", app: "\x1b[1;9C" },
  ])(
    "moves the shell prompt on $name but leaves it to full-screen apps",
    async ({ key, altKey = false, metaKey = false, prompt, app }) => {
      const core = await createCore();
      const event = {
        code: key,
        key,
        repeat: false,
        shiftKey: false,
        ctrlKey: false,
        altKey,
        metaKey,
        isComposing: false,
        getModifierState: () => false,
      } as unknown as KeyboardEvent;
      const send = () =>
        terminalPromptNavigationData(core, event, "MacIntel") ?? core.encodeKey(event);

      expect(send()).toBe(prompt);
      core.write("\x1b[?1049h");
      expect(send()).toBe(app);
      core.write("\x1b[?1049l");
      expect(send()).toBe(prompt);
    },
  );

  it("preserves styles, wide cells, and selection after WebAssembly memory grows", async () => {
    const core = await createCore();
    const runtime = core["runtime"];
    const grapheme = `e${"\u0301".repeat(64)}`;
    core.write(`\x1b[1;3;4;8;9;53;38;2;123;45;67;48;2;9;8;7m${grapheme}\x1b[0m界🙂`);
    const cells = core.snapshot().rowData[0]!.cells;
    expect(cells[0]).toEqual({
      text: grapheme,
      wide: 0,
      foreground: { r: 123, g: 45, b: 67 },
      background: { r: 9, g: 8, b: 7 },
      bold: true,
      italic: true,
      invisible: true,
      strikethrough: true,
      overline: true,
      underline: true,
      selected: false,
    });
    expect(cells.slice(1, 5).map(({ text, wide }) => ({ text, wide }))).toEqual([
      { text: "界", wide: 0 },
      { text: "", wide: GHOSTTY_CELL_WIDE.spacerTail },
      { text: "🙂", wide: 0 },
      { text: "", wide: GHOSTTY_CELL_WIDE.spacerTail },
    ]);

    runtime.memory.grow(1);
    core.setSelection({ x: 0, y: 0 }, { x: 2, y: 0 });
    expect(core.snapshot().rowData[0]!.cells[0]).toEqual({ ...cells[0], selected: true });
    core.clearSelection();
    expect(core.snapshot().rowData[0]!.cells[0]).toEqual(cells[0]);

    core.resetAndWrite("\x1b[2;7;38;2;40;100;200;48;2;12;34;56mC\x1b[0m");
    expect(core.snapshot().rowData[0]!.cells[0]).toMatchObject({
      text: "C",
      foreground: { r: 22, g: 59, b: 112 },
      background: { r: 40, g: 100, b: 200 },
      bold: false,
      underline: false,
      selected: false,
    });
  });

  it("resolves foreground and background independently without retaining prior cell colors", async () => {
    const core = await createCore();
    core.write(
      "\x1b[38;2;123;45;67mF\x1b[39;48;2;9;8;7mB\x1b[0mD\x1b[38;2;12;34;56;48;2;78;90;123mC\x1b[0mE",
    );
    expect(
      core
        .snapshot()
        .rowData[0]!.cells.slice(0, 6)
        .map(({ text, foreground, background }) => ({ text, foreground, background })),
    ).toEqual([
      { text: "F", foreground: { r: 123, g: 45, b: 67 }, background: { r: 0, g: 0, b: 0 } },
      { text: "B", foreground: { r: 255, g: 255, b: 255 }, background: { r: 9, g: 8, b: 7 } },
      { text: "D", foreground: { r: 255, g: 255, b: 255 }, background: { r: 0, g: 0, b: 0 } },
      { text: "C", foreground: { r: 12, g: 34, b: 56 }, background: { r: 78, g: 90, b: 123 } },
      { text: "E", foreground: { r: 255, g: 255, b: 255 }, background: { r: 0, g: 0, b: 0 } },
      { text: "", foreground: { r: 255, g: 255, b: 255 }, background: { r: 0, g: 0, b: 0 } },
    ]);
  });

  it("paints ANSI colors from the theme palette and repaints them on theme change", async () => {
    const core = await createCore();
    const theme = {
      foreground: { r: 255, g: 255, b: 255 },
      background: { r: 0, g: 0, b: 0 },
      cursor: { r: 255, g: 255, b: 255 },
    };
    const palette = Array.from({ length: 16 }, (_, index) => ({ r: index, g: 1, b: 2 }));
    core.write("\x1b[31mR\x1b[38;5;196mX\x1b[0m");
    core.setTheme({ ...theme, palette });
    let cells = core.snapshot().rowData[0]!.cells;
    expect(cells[0]!.foreground).toEqual({ r: 1, g: 1, b: 2 });
    expect(cells[1]!.foreground).toEqual({ r: 255, g: 0, b: 0 });

    core.setTheme({ ...theme, palette: palette.map((color) => ({ ...color, g: 9 })) });
    cells = core.snapshot().rowData[0]!.cells;
    expect(cells[0]!.foreground).toEqual({ r: 1, g: 9, b: 2 });
    expect(cells[1]!.foreground).toEqual({ r: 255, g: 0, b: 0 });
  });

  it("gives every terminal its own memory, which goes when the terminal does", async () => {
    const [quiet, busy] = await Promise.all([createCore(), createCore()]);
    const size = (core: GhosttyTerminalCore) => core["runtime"].memory.buffer.byteLength;
    const empty = size(quiet);
    busy.write("a full line of output\r\n".repeat(5_000));
    expect(size(busy)).toBeGreaterThan(empty);
    expect(size(quiet)).toBe(empty);
    busy.dispose();
    // The next terminal starts small again and still reads what it is given.
    const next = await createCore();
    next.write("hello");
    expect(size(next)).toBe(empty);
    expect(next.snapshot().rowData[0]!.text.trimEnd()).toBe("hello");
  });

  it("reuses a grown grapheme buffer and releases it on disposal", async () => {
    const core = await createCore();
    const runtime = core["runtime"];
    core.write("ASCII");
    core.snapshot();

    const grapheme = `z${"\u0301".repeat(256)}`;
    core.resetAndWrite(`${grapheme}X`);
    const alloc = vi.spyOn(runtime, "alloc");
    const free = vi.spyOn(runtime, "free");
    expect(
      core
        .snapshot()
        .rowData[0]!.cells.slice(0, 2)
        .map((cell) => cell.text),
    ).toEqual([grapheme, "X"]);
    expect(alloc).toHaveBeenCalledTimes(1);
    const allocation = alloc.mock.results[0]!;
    if (allocation.type !== "return") throw new Error("Grapheme allocation did not return");
    const buffer = allocation.value;
    const capacity = alloc.mock.calls[0]![0];

    core.write("\rQ\u0301");
    alloc.mockClear();
    expect(core.snapshot().rowData[0]!.cells[0]!.text).toBe("Q\u0301");
    expect(alloc).not.toHaveBeenCalled();
    core.dispose();
    expect(free).toHaveBeenCalledWith(buffer, capacity);
  });

  it.each(["varied", "identical"] as const)(
    "preserves Ghostty state through a full MiB of %s output without rollover resets",
    async (kind) => {
      const [core, reference] = await Promise.all([createCore(), createCore()]);
      const initial = "\x1b[31m";
      let state = createSession(initial);
      const first = readTerminalOutputUpdate(state.output, INITIAL_TERMINAL_OUTPUT_CURSOR);
      writeTerminalOutputUpdate(core, first);
      reference.resetAndWrite(initial);
      let cursor = first.cursor;
      const reset = vi.spyOn(core, "resetAndWrite");
      const inputs: string[] = [];
      let receivedCharacters = 0;

      for (let index = 0; index < 128; index += 1) {
        const data =
          kind === "identical"
            ? "x".repeat(8192)
            : `${index.toString().padStart(4, "0")}\r\n${"x".repeat(8186)}`;
        inputs.push(data);
        state = append(state, data);
        const update = readTerminalOutputUpdate(state.output, cursor);
        if (update.type !== "append") throw new Error(`Expected append, received ${update.type}`);
        receivedCharacters += update.data.length;
        writeTerminalOutputUpdate(core, update);
        cursor = update.cursor;
      }

      reference.write(inputs.join(""));
      expect(receivedCharacters).toBe(1024 * 1024);
      expect(state.output.retainedBytes).toBe(DEFAULT_MAX_TERMINAL_BUFFER_BYTES);
      expect(reset).not.toHaveBeenCalled();
      expect(core.snapshot()).toEqual(reference.snapshot());
    },
  );

  it("sends pastes and keys as a long running program wants them in a terminal drawn again", async () => {
    const drawnAgain = async (state: TerminalBufferState) => {
      const core = await createCore();
      writeTerminalOutputUpdate(
        core,
        readTerminalOutputUpdate(state.output, INITIAL_TERMINAL_OUTPUT_CURSOR),
      );
      return {
        paste: core.encodePaste("one\ntwo"),
        secondScreen: core.isAlternateScreen(),
        arrows: core.isApplicationCursorKeys(),
        mouse: core.isMouseTracking(),
        keyboard: core.hasKittyKeyboard(),
      };
    };
    const program = "\x1b[?1049h\x1b[?1h\x1b[?2004h\x1b[?1000;1006h\x1b[>1u";
    const wanted = {
      paste: "\x1b[200~one\ntwo\x1b[201~",
      secondScreen: true,
      arrows: true,
      mouse: true,
      keyboard: true,
    };
    let state = append(createSession("prompt % "), program);
    expect(await drawnAgain(state)).toEqual(wanted);

    for (let frame = 0; frame < 80; frame += 1) {
      state = append(state, `\x1b[H${"x".repeat(8 * 1024)}`);
    }
    expect(await drawnAgain(state)).toEqual(wanted);

    // Cleared from another device, the program still runs.
    state = applyTerminalAttachStreamEvent(state, {
      type: "cleared",
      threadId: "terminal-stream-test",
      terminalId: "term-1",
    });
    expect(await drawnAgain(state)).toEqual(wanted);
  });

  it("uses the whole height again when drawn anew in a taller window after vim was closed", async () => {
    const inThreeRows = "prompt % vim\r\n\x1b[?1049h\x1b[1;3rfile\x1b[?1049lprompt % ";
    const state = createSession(inThreeRows);
    const core = await createCore(undefined, 12, 6);
    writeTerminalOutputUpdate(
      core,
      readTerminalOutputUpdate(state.output, INITIAL_TERMINAL_OUTPUT_CURSOR),
    );
    core.write("ls\r\n1\r\n2\r\n3\r\n4\r\n5\r\n6");
    expect(core.snapshot().rowData.map((row) => row.text)).toEqual(["1", "2", "3", "4", "5", "6"]);
  });

  it("scrolls back through every line the server keeps of a terminal", async () => {
    const core = await createCore(undefined, 120, 40);
    const lines = Array.from({ length: 5_000 }, (_, index) => `line ${index} ${"x".repeat(80)}`);
    core.write(lines.join("\r\n"));
    expect(core.scrollbarState()?.total).toBe(5_000);
    core.scroll(-5_000);
    expect(core.snapshot().rowData[0]?.text).toBe(lines[0]);
  });

  it("preserves Unicode and split ANSI parser state across batched renderer reads", async () => {
    const [core, reference] = await Promise.all([createCore(), createCore()]);
    let state = createSession("");
    const first = readTerminalOutputUpdate(state.output, INITIAL_TERMINAL_OUTPUT_CURSOR);
    writeTerminalOutputUpdate(core, first);
    let cursor = first.cursor;
    const reset = vi.spyOn(core, "resetAndWrite");
    const inputs = [
      `${"a".repeat(16_383)}🙂`,
      "\x1b[3",
      "1m",
      "e",
      "\u0301界🙂",
      "\x1b[0",
      "m\r\n",
      "\x1b]8;;https://t3.codes\x1b",
      "\\link",
      "\x1b]8;;\x1b",
      "\\\x1b[?1049h",
      "alternate",
      "\x1b[?1049l",
      "\r\nend",
    ];
    let received = "";
    for (const [index, data] of inputs.entries()) {
      state = append(state, data);
      if (index % 3 !== 0 && index !== inputs.length - 1) continue;
      const update = readTerminalOutputUpdate(state.output, cursor);
      if (update.type !== "append") throw new Error(`Expected append, received ${update.type}`);
      received += update.data;
      writeTerminalOutputUpdate(core, update);
      cursor = update.cursor;
    }

    reference.write(inputs.join(""));
    expect(received).toBe(inputs.join(""));
    expect(reset).not.toHaveBeenCalled();
    expect(core.snapshot()).toEqual(reference.snapshot());
  });

  it("answers a live VT query when batched reads cross a chunk compaction", async () => {
    const replies: string[] = [];
    const core = await createCore((data) => replies.push(data));
    core.write("\x1b[5n");
    expect(replies).toEqual(["\x1b[0n"]);
    replies.length = 0;

    let state = createSession("");
    const initial = readTerminalOutputUpdate(state.output, INITIAL_TERMINAL_OUTPUT_CURSOR);
    writeTerminalOutputUpdate(core, initial);
    let cursor = initial.cursor;
    for (let index = 0; index < 1000; index += 1) {
      state = append(state, "x");
      const update = readTerminalOutputUpdate(state.output, cursor);
      writeTerminalOutputUpdate(core, update);
      cursor = update.cursor;
    }
    for (let index = 0; index < 24; index += 1) state = append(state, "x");
    state = append(state, "\x1b[5n");
    const update = readTerminalOutputUpdate(state.output, cursor);
    writeTerminalOutputUpdate(core, update);

    expect({ type: update.type, replies }).toEqual({ type: "append", replies: ["\x1b[0n"] });
  });

  it("recovers a lagging renderer once from bounded output and resumes appending", async () => {
    const [core, reference] = await Promise.all([createCore(), createCore()]);
    let state = createSession("\x1b[31mold");
    const initial = readTerminalOutputUpdate(state.output, INITIAL_TERMINAL_OUTPUT_CURSOR);
    writeTerminalOutputUpdate(core, initial);
    const reset = vi.spyOn(core, "resetAndWrite");
    const data = "line\r\n".repeat(8192);
    for (let index = 0; index < 16; index += 1) state = append(state, data);

    const recovery = readTerminalOutputUpdate(state.output, initial.cursor);
    if (recovery.type !== "reset") throw new Error(`Expected reset, received ${recovery.type}`);
    expect(new TextEncoder().encode(recovery.data).byteLength).toBe(
      DEFAULT_MAX_TERMINAL_BUFFER_BYTES,
    );
    writeTerminalOutputUpdate(core, recovery);
    reference.resetAndWrite(recovery.data);
    expect(core.snapshot()).toEqual(reference.snapshot());

    state = append(state, "\r\nlatest");
    const next = readTerminalOutputUpdate(state.output, recovery.cursor);
    expect(next.type).toBe("append");
    writeTerminalOutputUpdate(core, next);
    reference.write("\r\nlatest");
    expect(reset).toHaveBeenCalledTimes(1);
    expect(core.snapshot()).toEqual(reference.snapshot());
  });

  it("replays the latest retained output when WASM arrives after several events", async () => {
    const pendingCore = createCore();
    let state = createSession("before");
    state = append(state, "\r\nduring ");
    state = append(state, "🙂 load");
    const core = await pendingCore;
    const first = readTerminalOutputUpdate(state.output, INITIAL_TERMINAL_OUTPUT_CURSOR);
    writeTerminalOutputUpdate(core, first);
    const reference = await createCore();
    reference.resetAndWrite(terminalOutputText(state.output));
    const reset = vi.spyOn(core, "resetAndWrite");

    state = append(state, "\r\nafter");
    const next = readTerminalOutputUpdate(state.output, first.cursor);
    expect(next).toMatchObject({ type: "append", data: "\r\nafter" });
    writeTerminalOutputUpdate(core, next);
    reference.write("\r\nafter");
    expect(reset).not.toHaveBeenCalled();
    expect(core.snapshot()).toEqual(reference.snapshot());
  });

  it("starts a catch-up snapshot outside any interrupted control or UTF-8 character", async () => {
    const reply = vi.fn();
    const core = await createCore(reply);
    for (const pending of [
      "\x1b[31",
      "\x1b]10;?",
      "\x1bP$q",
      grid(20, 8).slice(0, -1),
      Uint8Array.of(0xe7),
    ]) {
      core.write(pending);
      core.resetAndWrite(grid(30, 6) + "after");
      expect(core.snapshot().rowData[0]?.text).toBe("after");
    }
    expect(reply).not.toHaveBeenCalled();
    core.write("\x1b[6n");
    expect(reply).toHaveBeenCalledOnce();
  });

  it("resets real Ghostty for a repeated snapshot, clear, restart, and a fresh attach", async () => {
    const [core, reference] = await Promise.all([createCore(), createCore()]);
    let state = createSession("hello");
    const initial = readTerminalOutputUpdate(state.output, INITIAL_TERMINAL_OUTPUT_CURSOR);
    writeTerminalOutputUpdate(core, initial);
    let cursor = initial.cursor;

    const snapshot = {
      threadId: "terminal-stream-test",
      terminalId: "term-1",
      cwd: "/repo",
      worktreePath: null,
      status: "running" as const,
      pid: 456,
      history: "hello",
      exitCode: null,
      exitSignal: null,
      label: "Terminal",
      updatedAt: "2026-09-04T00:00:01.000Z",
    };
    const events = [
      { type: "snapshot", snapshot },
      { type: "cleared", threadId: snapshot.threadId, terminalId: snapshot.terminalId },
      { type: "restarted", threadId: snapshot.threadId, terminalId: snapshot.terminalId, snapshot },
    ] as const;
    for (const event of events) {
      core.write("\r\nstale local text");
      state = applyTerminalAttachStreamEvent(state, event);
      const update = readTerminalOutputUpdate(state.output, cursor);
      expect(update.type).toBe("reset");
      writeTerminalOutputUpdate(core, update);
      cursor = update.cursor;
      reference.resetAndWrite(event.type === "cleared" ? "" : "hello");
      expect(core.snapshot()).toEqual(reference.snapshot());
    }

    core.write("\r\nstale local text");
    state = createSession("hello");
    const reattached = readTerminalOutputUpdate(state.output, cursor);
    expect(reattached.type).toBe("reset");
    writeTerminalOutputUpdate(core, reattached);
    reference.resetAndWrite("hello");
    expect(core.snapshot()).toEqual(reference.snapshot());
  });
});

it("reports the mouse in the column and row drawn under it", async () => {
  // A letter of the default font is no whole number of pixels wide.
  const cellWidth = 7.22;
  const cellHeight = 18.4;
  const cols = 200;
  const rows = 50;
  const core = await GhosttyTerminalCore.create(
    cols,
    rows,
    cellWidth,
    cellHeight,
    {
      foreground: { r: 255, g: 255, b: 255 },
      background: { r: 0, g: 0, b: 0 },
      cursor: { r: 255, g: 255, b: 255 },
    },
    () => {},
  );
  const press = (x: number, y: number) =>
    core.encodeMouse({
      action: "press",
      button: 1,
      mods: 0,
      x,
      y,
      screenWidth: cols * cellWidth,
      screenHeight: rows * cellHeight,
      cellWidth,
      cellHeight,
      paddingLeft: 0,
      paddingRight: 0,
      paddingTop: 0,
      paddingBottom: 0,
      anyButtonPressed: true,
    });
  try {
    core.write("\x1b[?1000h\x1b[?1006h");
    for (const column of [1, 20, 100, 200]) {
      for (const row of [1, 25, 50]) {
        expect(press((column - 0.5) * cellWidth, (row - 0.5) * cellHeight)).toBe(
          `\x1b[<0;${column};${row}M`,
        );
      }
    }
    // A program that asks for pixels gets the pixels.
    core.write("\x1b[?1016h");
    expect(press(700, 400)).toBe("\x1b[<0;700;400M");
  } finally {
    core.dispose();
  }
});
