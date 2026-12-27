import { TERMINAL_SIZE_MARK } from "@t3tools/shared/terminalModes";

type Output = string | Uint8Array;
interface Sink {
  write(data: Output): void;
  anchor(active: boolean): void;
  size(cols: number, rows: number): void;
  redraw(up: number, repeated: string): void;
  /** The program asked for a color (OSC 10 to 12), or whether the window is light or dark (996). */
  color(query: string): void;
}

// eslint-disable-next-line no-control-regex -- Line editor boundaries and terminal reset.
const EDITOR = /\x1b\[0m\x1b\[27m\x1b\[24m\x1b\[J|\x1b\[\?2004[hl]|\x1bc/;
// A multi-row redraw can still address the old width. Require a cursor-up
// or a repeat spanning more than one physical row, never just an erase.
const REDRAW =
  // eslint-disable-next-line no-control-regex -- Readline and Node redraw controls.
  /\r\x1b\[K\r\x1b\[A|\x1b\[(\d{1,3})A|(?:\r\x1b\[K\r|\x1b\[1G\x1b\[0J)([ -~]{1,1001})/;
// eslint-disable-next-line no-control-regex -- Ghostty leaves these to the window.
const COLOR_QUERY = /\x1b\]1[0-2];\?(?:\x07|\x1b\\)|\x1b\[\?996n/;
const CONTROLS = new RegExp(
  `${TERMINAL_SIZE_MARK.source}(${REDRAW.source})?|${EDITOR.source}|(${COLOR_QUERY.source})`,
  "g",
);
const MAX_PREFIX = "\x1b]7770;1000;500\x07\r\x1b[K\r\x1b[A".length - 1;
const bytePositions = new TextDecoder("latin1");

/** Pass through the PTY stream as it arrives. Keep only enough already-written
 * text to recognize controls split across writes, never a pending line. */
export class PtyStream {
  private readonly sink: Sink;
  private tail = "";
  private editor: "readline" | "zle" | null = null;
  private newline = false;

  constructor(sink: Sink) {
    this.sink = sink;
  }

  reset(): void {
    this.tail = "";
    this.editor = null;
    this.newline = false;
  }

  write(data: Output): void {
    if (!data.length) return;
    if (this.newline) {
      if (data[0] !== "\r" && data[0] !== 13) this.sink.anchor(true);
      this.newline = false;
    }
    if (
      typeof data === "string" &&
      !this.tail &&
      !data.includes("\x1b") &&
      (this.editor !== "readline" || !data.includes("\n"))
    ) {
      this.sink.write(data);
      return;
    }
    // Use one code unit per byte for indexing only. Ghostty receives the
    // original bytes, including splits inside UTF-8 characters.
    const text = this.tail + (typeof data === "string" ? data : bytePositions.decode(data));
    const offset = this.tail.length;
    let from = offset;
    let keep = MAX_PREFIX;
    for (const match of text.matchAll(CONTROLS)) {
      const [, cols, rows, redraw = "", up, run = "", query] = match;
      const end = match.index + match[0].length;
      if (end <= offset) continue;
      if (cols) {
        const boundary = end - redraw.length;
        if (boundary > offset) {
          // Complete an ignored OSC if its prefix already reached Ghostty.
          this.output(data, text, from, match.index < offset ? boundary : match.index);
          this.sink.size(Number(cols), Number(rows));
          from = boundary;
        }
        if (!redraw) continue;
        // Wait for the first *additional* printable cell, even across
        // writes. Everything up to it has already reached the screen.
        if (run && run.length <= Number(cols)) {
          if (end === text.length) keep = end - match.index;
          continue;
        }
        const split = run ? end - run.length + Number(cols) : end;
        if (split < offset) continue;
        this.output(data, text, from, split);
        this.sink.redraw(Number(up) || 1, run.slice(0, Number(cols)));
        from = split;
        continue;
      }
      this.output(data, text, from, end);
      if (query) {
        // In order with Ghostty's own answers: programs stop waiting at the next one.
        this.sink.color(query);
        from = end;
        continue;
      }
      // ZLE enables paste after its prompt. Readline does so before it.
      const pasteOn = match[0].endsWith("h");
      if (!pasteOn || this.editor !== "zle") {
        this.editor = pasteOn ? "readline" : match[0].endsWith("J") ? "zle" : null;
        this.sink.anchor(this.editor !== null);
      }
      from = end;
    }
    this.output(data, text, from, text.length);
    const tail = text.slice(-keep);
    this.tail = tail.includes("\x1b") ? tail : "";
  }

  private output(data: Output, text: string, from: number, end: number): void {
    if (from === end) return;
    const offset = this.tail.length;
    if (this.editor === "readline") {
      // Only the last prompt line is painted anew. LF CR is a forced wrap.
      const block = text.slice(from, end);
      this.newline = end === text.length && block.endsWith("\n");
      let before = this.newline ? block.length - 1 : block.length;
      while (before > 0) {
        before = block.lastIndexOf("\n", before - 1);
        if (before < 0) break;
        if (block[before + 1] === "\r") continue;
        const next = from + before + 1;
        this.sink.write(data.slice(from - offset, next - offset));
        from = next;
        this.sink.anchor(true);
        break;
      }
    }
    if (from < end) this.sink.write(data.slice(from - offset, end - offset));
  }
}
