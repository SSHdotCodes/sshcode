/**
 * Turns raw terminal bytes (already decoded to text) into a bounded tail that
 * a timeline can show. Runs on the server before output crosses the wire, and
 * again on clients when they splice appends onto what they hold, so both sides
 * must reach the same state from the same input.
 *
 * It models a small terminal: the last `LIVE_LINES` lines form a window that
 * cursor movement can rewrite, so `\r` progress bars and multi-line redraws
 * (docker pull, pnpm, test reporters) keep only their latest frame. Older lines
 * are fixed text. The model has no width, so lines never wrap.
 *
 * - Colours and text attributes (SGR) survive as canonical `ESC[0;…m` codes.
 *   Every line starts from the default style and resets at its end, so any line
 *   boundary is a safe place to cut. `terminalOutputSpans` reads them back.
 * - Cursor moves, line and screen erases, and save/restore are applied. Other
 *   escape sequences (titles, modes) and control characters are dropped.
 * - Only the last `maxChars` survive, cut at a line boundary when possible.
 *
 * Chunks can split an escape sequence, so the unfinished fragment is carried in
 * `pending` until the next chunk arrives.
 */
export interface TerminalOutputState {
  /** What to show: fixed lines, then the window. Contains only SGR escapes. */
  readonly text: string;
  /** True once anything was dropped from the front. */
  readonly truncated: boolean;
  /** An unfinished escape sequence awaiting the next chunk. */
  readonly pending: string;
  readonly screen: TerminalScreen;
}

/** A styled stretch of one line. `pen` is canonical SGR parameters, "" for default. */
interface Run {
  readonly pen: string;
  readonly text: string;
}
type Line = ReadonlyArray<Run>;

interface TerminalScreen {
  /** Scrolled-out lines, each ending in newline, as head + tail. Only the tail grows, so a cut
   * usually slices the head instead of copying all scrollback on every chunk. */
  readonly settled: readonly [head: string, tail: string];
  /** Never empty. */
  readonly lines: ReadonlyArray<Line>;
  /** Past the last line after a jump to a row nothing was written on yet. */
  readonly row: number;
  readonly col: number;
  readonly pen: string;
  readonly saved: { readonly row: number; readonly col: number } | null;
}

export const EMPTY_TERMINAL_OUTPUT: TerminalOutputState = {
  text: "",
  truncated: false,
  pending: "",
  screen: { settled: ["", ""], lines: [[]], row: 0, col: 0, pen: "", saved: null },
};

/** The default tail kept for one running command, in UTF-16 code units. */
export const TERMINAL_OUTPUT_TAIL_CHARS = 64 * 1024;

export const TERMINAL_OUTPUT_MAX_SPANS = 2_000;

/** Lines that cursor movement can still reach; older output is fixed. */
const LIVE_LINES = 64;

// Longest fragment we will hold waiting for an escape sequence to finish.
const MAX_PENDING_ESCAPE = 64;

// Redrawing a line reads all of it for every tab. In a longer one a tab stays one plain character.
const MAX_TABBED_REDRAW = 4_096;

const ESC = "\u001b";

function sgr(pen: string): string {
  return pen === "" ? `${ESC}[0m` : `${ESC}[0;${pen}m`;
}

// Lengths of lines already measured. Lines are never mutated once a feed ends.
const lineLengths = new WeakMap<Line, number>();

function lineLength(line: Line): number {
  // Most lines have only one style. Their text already stores the length.
  if (line.length <= 1) return line[0]?.text.length ?? 0;
  const cached = lineLengths.get(line);
  if (cached !== undefined) return cached;
  let length = 0;
  for (const run of line) length += run.text.length;
  lineLengths.set(line, length);
  return length;
}

// Past this many style changes, a line's oldest runs lose their style. Rendering
// already caps spans, and it keeps per-write work bounded on colour-per-character output.
const MAX_LINE_RUNS = 2_048;

/**
 * Runs covering columns [start, end) of `line`. Half of an emoji cut in two becomes a blank, as in
 * a terminal; with `joined`, the other half follows and it stays.
 */
function sliceLine(line: Line, start: number, end: number, joined = false): Array<Run> {
  const out: Array<Run> = [];
  let offset = 0;
  for (const run of line) {
    const runEnd = offset + run.text.length;
    if (runEnd > start && offset < end) {
      let text = run.text.slice(Math.max(0, start - offset), end - offset);
      if (start > offset) text = text.replace(/^[\udc00-\udfff]/, " ");
      if (runEnd > end && !joined) text = text.replace(/[\ud800-\udbff]$/, " ");
      out.push({ pen: run.pen, text });
    }
    offset = runEnd;
    if (offset >= end) break;
  }
  return out;
}

function pushRun(runs: Array<Run>, run: Run): void {
  if (run.text.length === 0) return;
  const last = runs.at(-1);
  if (last !== undefined && last.pen === run.pen) {
    runs[runs.length - 1] = { pen: last.pen, text: last.text + run.text };
  } else {
    runs.push(run);
  }
}

/** Drops the first `count` columns of a line this feed owns, in place. */
function trimLineStart(runs: Array<Run>, count: number): void {
  let dropped = 0;
  let remaining = count;
  while (remaining > 0 && dropped < runs.length) {
    const run = runs[dropped]!;
    if (run.text.length <= remaining) {
      remaining -= run.text.length;
      dropped += 1;
    } else {
      runs[dropped] = { pen: run.pen, text: run.text.slice(remaining) };
      remaining = 0;
    }
  }
  if (dropped > 0) runs.splice(0, dropped);
}

/** `line` with `text` written over it from `col`, as a terminal overwrites. */
function writeLine(line: Line, col: number, text: string, pen: string): Line {
  const length = lineLength(line);
  if (col === length) {
    // The common case: printing at the end of the line.
    const runs = line.slice();
    pushRun(runs, { pen, text });
    return runs;
  }
  const runs: Array<Run> = [];
  // A chunk can end between the two halves of an emoji.
  const joined = /^[\udc00-\udfff]/.test(text);
  for (const run of sliceLine(line, 0, Math.min(col, length), joined)) pushRun(runs, run);
  if (col > length) pushRun(runs, { pen: "", text: " ".repeat(col - length) });
  pushRun(runs, { pen, text });
  for (const run of sliceLine(line, col + text.length, length)) pushRun(runs, run);
  return runs;
}

/** Columns from `col` to the next tab stop, in a line where a tab counts as one column. */
function toTabStop(col: number, lastTab: number): number {
  return 8 - ((col - lastTab - 1) % 8);
}

/** Erase in line: 0 cursor to end, 1 start to cursor, 2 whole line. */
function eraseLine(line: Line, col: number, mode: number): Line {
  const length = lineLength(line);
  if (mode === 0) return sliceLine(line, 0, col);
  if (mode === 1) {
    const runs: Array<Run> = [];
    pushRun(runs, { pen: "", text: " ".repeat(Math.min(col + 1, length)) });
    for (const run of sliceLine(line, col + 1, length)) pushRun(runs, run);
    return runs;
  }
  return [];
}

function serializeLine(line: Line): string {
  let out = "";
  let current = "";
  for (const run of line) {
    if (run.pen !== current) {
      out += sgr(run.pen);
      current = run.pen;
    }
    out += run.text;
  }
  return current === "" ? out : out + sgr("");
}

interface Attributes {
  bold: boolean;
  dim: boolean;
  italic: boolean;
  underline: boolean;
  strike: boolean;
  inverse: boolean;
  fg: string;
  bg: string;
}

function parsePen(pen: string): Attributes {
  const attributes: Attributes = {
    bold: false,
    dim: false,
    italic: false,
    underline: false,
    strike: false,
    inverse: false,
    fg: "",
    bg: "",
  };
  if (pen !== "") applySgr(attributes, pen.split(";").map(Number));
  return attributes;
}

function formatPen(attributes: Attributes): string {
  const parts: Array<string> = [];
  if (attributes.bold) parts.push("1");
  if (attributes.dim) parts.push("2");
  if (attributes.italic) parts.push("3");
  if (attributes.underline) parts.push("4");
  if (attributes.inverse) parts.push("7");
  if (attributes.strike) parts.push("9");
  if (attributes.fg !== "") parts.push(attributes.fg);
  if (attributes.bg !== "") parts.push(attributes.bg);
  return parts.join(";");
}

/** Reads an extended colour (`5;n` or `2;r;g;b`) starting at `index`; returns the code and next index. */
function extendedColor(
  code: number,
  params: ReadonlyArray<number>,
  index: number,
): [string | undefined, number] {
  const mode = params[index + 1];
  if (mode === 5) {
    const value = params[index + 2];
    return value === undefined || value > 255
      ? [undefined, index + 3]
      : [`${code};5;${value}`, index + 3];
  }
  if (mode === 2) {
    const [r, g, b] = [params[index + 2], params[index + 3], params[index + 4]];
    if (r === undefined || g === undefined || b === undefined) return [undefined, index + 5];
    return [`${code};2;${r & 255};${g & 255};${b & 255}`, index + 5];
  }
  return [undefined, index + 2];
}

function applySgr(attributes: Attributes, params: ReadonlyArray<number>): void {
  if (params.length === 0) params = [0];
  for (let index = 0; index < params.length;) {
    const code = params[index]!;
    if (code === 0 || Number.isNaN(code)) {
      Object.assign(attributes, parsePen(""));
    } else if (code === 1) attributes.bold = true;
    else if (code === 2) attributes.dim = true;
    else if (code === 3) attributes.italic = true;
    else if (code === 4) attributes.underline = true;
    else if (code === 7) attributes.inverse = true;
    else if (code === 9) attributes.strike = true;
    else if (code === 22) attributes.bold = attributes.dim = false;
    else if (code === 23) attributes.italic = false;
    else if (code === 24) attributes.underline = false;
    else if (code === 27) attributes.inverse = false;
    else if (code === 29) attributes.strike = false;
    else if ((code >= 30 && code <= 37) || (code >= 90 && code <= 97)) attributes.fg = String(code);
    else if ((code >= 40 && code <= 47) || (code >= 100 && code <= 107))
      attributes.bg = String(code);
    else if (code === 39) attributes.fg = "";
    else if (code === 49) attributes.bg = "";
    else if (code === 38 || code === 48 || code === 58) {
      // 58 colours the underline, which isn't shown; its numbers are no codes of their own.
      const [color, next] = extendedColor(code, params, index);
      if (color !== undefined && code !== 58) attributes[code === 38 ? "fg" : "bg"] = color;
      index = next;
      continue;
    }
    index += 1;
  }
}

const STRING_SEQUENCE_INTRODUCERS = new Set(["]", "P", "X", "_", "^"]);

/** Length of a complete escape sequence starting at `index` (an ESC), or -1 if unfinished. */
function escapeLength(input: string, index: number): number {
  const next = input[index + 1];
  if (next === undefined) return -1;
  if (next === "[") {
    // CSI: parameters/intermediates, then a final byte in @-~.
    for (let cursor = index + 2; cursor < input.length; cursor += 1) {
      const code = input.charCodeAt(cursor);
      // Like xterm.js, a new ESC cancels an unfinished CSI so the next sequence parses intact.
      if (code === 0x1b) return cursor - index;
      // CAN and SUB cancel the CSI and are consumed.
      if (code === 0x18 || code === 0x1a) return cursor - index + 1;
      if (code >= 0x40 && code <= 0x7e) return cursor - index + 1;
    }
    return -1;
  }
  if (STRING_SEQUENCE_INTRODUCERS.has(next)) {
    // OSC/DCS/SOS/APC/PM end at BEL or ST (ESC \). A newline also ends one (and is
    // kept), so a stray introducer in binary output can't hide everything after it.
    for (let cursor = index + 2; cursor < input.length; cursor += 1) {
      if (input[cursor] === "\u0007") return cursor - index + 1;
      if (input[cursor] === "\u0018" || input[cursor] === "\u001a") return cursor - index + 1;
      if (input[cursor] === "\n") return cursor - index;
      if (input[cursor] === ESC) {
        if (cursor + 1 >= input.length) return -1;
        if (input[cursor + 1] === "\\") return cursor - index + 2;
      }
    }
    return -1;
  }
  // Charset designation (ESC ( B) takes three; other two-byte sequences (ESC 7) two.
  if (next === "(" || next === ")" || next === "*" || next === "+") {
    return index + 2 < input.length ? 3 : -1;
  }
  const first = input.charCodeAt(index + 1);
  if (first >= 0xd800 && first <= 0xdbff) {
    if (index + 2 >= input.length) return -1;
    const low = input.charCodeAt(index + 2);
    if (low >= 0xdc00 && low <= 0xdfff) return 3;
  }
  return 2;
}

const penTransitions = new Map<string, string>();

/** CSI parameters as numbers. Colon sub-parameters (`38:2::r:g:b`) carry an optional
    colour-space id that the semicolon form (`38;2;r;g;b`) has no slot for. */
function csiParams(params: string): Array<number> {
  const numbers: Array<number> = [];
  for (const part of params.split(";")) {
    if (!part.includes(":")) {
      numbers.push(Number(part));
      continue;
    }
    const sub = part.split(":").map(Number);
    if (sub[0] === 4) {
      // Underline styles: `4:0` is none, `4:3` curly.
      numbers.push(sub[1] === 0 ? 24 : 4);
      continue;
    }
    const extended = sub[0] === 38 || sub[0] === 48 || sub[0] === 58;
    if (extended && sub[1] === 2 && sub.length >= 6) sub.splice(2, 1);
    numbers.push(...sub);
  }
  return numbers;
}

/** A mutable copy of the screen, for applying one chunk. */
class Terminal {
  settledHead: string;
  settledTail: string;
  lines: Array<Line>;
  row: number;
  col: number;
  pen: string;
  saved: { row: number; col: number } | null;
  /** Output was discarded on purpose (scrollback cleared or window over budget). */
  dropped = false;
  readonly maxChars: number;
  /** Lines created during this feed, which it may extend in place. */
  private readonly owned = new WeakSet<Line>();

  constructor(screen: TerminalScreen, maxChars: number) {
    this.maxChars = maxChars;
    [this.settledHead, this.settledTail] = screen.settled;
    this.lines = screen.lines.slice();
    this.row = screen.row;
    this.col = screen.col;
    this.pen = screen.pen;
    this.saved = screen.saved;
  }

  /**
   * A tab counts as one column. Before `count` columns from the cursor change, the tabs among
   * them become the blanks they show, so the text behind them stays in its place.
   */
  openTabs(count: number): void {
    const line = this.lines[this.row];
    if (!line) return;
    let length = lineLength(line);
    if (length > MAX_TABBED_REDRAW) return;
    const end = this.col + count;
    if (!sliceLine(line, this.col, end, true).some((run) => run.text.includes("\t"))) return;
    let col = 0;
    let lastTab = -1;
    let savedCol = this.saved?.row === this.row ? this.saved.col : 0;
    const runs = line.map(({ pen, text }) => {
      let out = "";
      let from = 0;
      for (let tab = text.indexOf("\t"); tab !== -1; tab = text.indexOf("\t", from)) {
        out += text.slice(from, tab);
        col += tab - from;
        from = tab + 1;
        const width = toTabStop(col, lastTab);
        const open = col >= this.col && col < end && length <= MAX_TABBED_REDRAW;
        if (open) length += width - 1;
        if (open && savedCol > col) savedCol += width - 1;
        out += open ? " ".repeat(width) : "\t";
        col += open ? width : 1;
        lastTab = col - 1;
      }
      col += text.length - from;
      return { pen, text: out + text.slice(from) };
    });
    this.lines[this.row] = runs;
    if (this.saved?.row === this.row) this.saved = { row: this.row, col: savedCol };
  }

  write(text: string): void {
    this.reachRow();
    let line = this.lines[this.row]!;
    // A fresh log line needs neither a copy nor an entry in the ownership set.
    // A later write can copy it just like a line from the previous chunk.
    if (line.length === 0 && this.col === 0 && text.length <= this.maxChars) {
      this.lines[this.row] = [{ pen: this.pen, text }];
      this.col = text.length;
      return;
    }
    if (this.col < lineLength(line)) {
      this.openTabs(text.length);
      line = this.lines[this.row]!;
    }
    const length = lineLength(line);
    if (this.col === length && this.owned.has(line)) {
      // Printing at the end of a line this feed already copied: extend it in place.
      pushRun(line as Array<Run>, { pen: this.pen, text });
      if (line.length > 1) lineLengths.set(line, length + text.length);
    } else {
      line = writeLine(line, this.col, text, this.pen);
      this.owned.add(line);
    }
    this.col += text.length;
    if (line.length > MAX_LINE_RUNS) {
      // Fold all but the newest runs into one plain run, so trimming below eats it cheaply.
      const keep = line.length - MAX_LINE_RUNS / 8;
      const plain = line
        .slice(0, keep)
        .map((run) => run.text)
        .join("");
      line = [{ pen: "", text: plain }, ...line.slice(keep)];
      this.owned.add(line);
    }
    // A line keeps only its last `maxChars` columns, trimmed on every write so the
    // result never depends on how the output was split into chunks.
    const current = lineLength(line);
    if (current > this.maxChars) {
      let removed = current - this.maxChars;
      if (!this.owned.has(line)) {
        line = line.slice();
        this.owned.add(line);
      }
      trimLineStart(line as Array<Run>, removed);
      // Never start on a lone low surrogate.
      const first = line[0]?.text.charCodeAt(0) ?? 0;
      if (first >= 0xdc00 && first <= 0xdfff) {
        trimLineStart(line as Array<Run>, 1);
        removed += 1;
      }
      if (line.length > 1) lineLengths.set(line, current - removed);
      this.dropped = true;
      this.col = Math.max(0, this.col - removed);
      if (this.saved !== null && this.saved.row === this.row) {
        this.saved = { ...this.saved, col: Math.max(0, this.saved.col - removed) };
      }
    }
    this.lines[this.row] = line;
  }

  /** Makes the blank rows between the last line and the cursor. */
  reachRow(): void {
    while (this.lines.length <= this.row) this.lines.push([]);
  }

  newline(): void {
    this.row += 1;
    this.col = 0;
    this.reachRow();
    while (this.lines.length > LIVE_LINES) this.scrollOut();
  }

  /** Moves the top line out of the window into scrollback; returns its length. */
  scrollOut(): number {
    const line = this.lines.shift()!;
    this.settle(line);
    this.row -= 1;
    if (this.saved !== null) this.saved = { ...this.saved, row: Math.max(0, this.saved.row - 1) };
    return lineLength(line);
  }

  /** Fixes a line that left the window, keeping scrollback near the tail size as it grows. */
  settle(line: Line): void {
    this.settledTail += `${serializeLine(line)}\n`;
    if (this.settledHead.length + this.settledTail.length > 2 * this.maxChars) {
      [this.settledHead, this.settledTail = ""] = terminalOutputTailParts(
        [this.settledHead, this.settledTail],
        this.maxChars,
      ).parts;
      this.dropped = true;
    }
  }

  moveTo(row: number, col: number, lastRow = Math.max(this.lines.length - 1, this.row)): void {
    this.row = Math.max(0, Math.min(lastRow, row));
    // A huge column (ESC[999999999C) would otherwise pad a line past any string limit.
    this.col = Math.max(0, Math.min(TERMINAL_OUTPUT_TAIL_CHARS, col));
  }

  /**
   * To a row counted from the top of the window, as `watch` draws its screen. One further down
   * than the window can be is a program looking for the bottom: the last line.
   */
  moveToRow(row: number, col: number): void {
    this.moveTo(row, col, row < LIVE_LINES ? row : this.lines.length - 1);
  }

  csi(params: string, final: string): void {
    if (/^[?>=<]/u.test(params)) {
      // Leaving a full-screen program: what comes next goes below its last picture. Other mode
      // switches (cursor visibility, bracketed paste) show nothing.
      if (final === "l" && /^\?(?:47|1047|1049)$/u.test(params)) {
        this.row = this.lines.length - 1;
        this.col = 0;
        if (lineLength(this.lines[this.row]!) > 0) this.newline();
      }
      return;
    }
    if (final === "m") {
      const key = `${this.pen}|${params}`;
      let pen = penTransitions.get(key);
      if (pen === undefined) {
        const attributes = parsePen(this.pen);
        applySgr(attributes, params === "" ? [] : csiParams(params));
        pen = formatPen(attributes);
        if (penTransitions.size >= 512) penTransitions.clear();
        penTransitions.set(key, pen);
      }
      this.pen = pen;
      return;
    }
    const numbers = params === "" ? [] : csiParams(params);
    const count = Math.max(1, numbers[0] || 1);
    switch (final) {
      case "A":
        return this.moveTo(this.row - count, this.col);
      case "B":
        return this.moveTo(this.row + count, this.col);
      case "C":
        return this.moveTo(this.row, this.col + count);
      case "D":
        return this.moveTo(this.row, this.col - count);
      case "E":
        return this.moveTo(this.row + count, 0);
      case "F":
        return this.moveTo(this.row - count, 0);
      case "G":
        return this.moveTo(this.row, count - 1);
      case "H":
      case "f":
        // Rows count from the top of the window: there is no fixed screen height.
        return this.moveToRow(count - 1, Math.max(1, numbers[1] || 1) - 1);
      case "d":
        return this.moveToRow(count - 1, this.col);
      case "X": {
        // Erase characters in place. Columns past the written line are already blank.
        this.openTabs(count);
        const line = this.lines[this.row];
        if (!line) return;
        const width = Math.min(count, lineLength(line) - this.col);
        if (width > 0) this.lines[this.row] = writeLine(line, this.col, " ".repeat(width), "");
        return;
      }
      case "K":
        if (this.row >= this.lines.length) return;
        this.lines[this.row] = eraseLine(this.lines[this.row]!, this.col, numbers[0] ?? 0);
        return;
      case "J": {
        const mode = numbers[0] ?? 0;
        if (mode <= 1 && this.row >= this.lines.length) {
          if (mode === 1) this.lines = this.lines.map(() => []);
        } else if (mode === 0) {
          this.lines[this.row] = eraseLine(this.lines[this.row]!, this.col, 0);
          this.lines.length = this.row + 1;
        } else if (mode === 1) {
          for (let row = 0; row < this.row; row += 1) this.lines[row] = [];
          this.lines[this.row] = eraseLine(this.lines[this.row]!, this.col, 1);
        } else if (mode === 3) {
          if (this.settledHead !== "" || this.settledTail !== "") this.dropped = true;
          this.settledHead = "";
          this.settledTail = "";
        } else {
          // A cleared screen starts the window over; what scrolled out stays.
          this.lines = [[]];
          this.row = 0;
          this.col = 0;
        }
        return;
      }
      case "s":
        this.saved = { row: this.row, col: this.col };
        return;
      case "u":
        if (this.saved !== null) this.moveTo(this.saved.row, this.saved.col);
        return;
      default:
    }
  }

  escape(sequence: string): void {
    if (sequence[1] === "[") {
      this.csi(sequence.slice(2, -1), sequence.at(-1)!);
    } else if (sequence === `${ESC}7`) {
      this.saved = { row: this.row, col: this.col };
    } else if (sequence === `${ESC}8`) {
      if (this.saved !== null) this.moveTo(this.saved.row, this.saved.col);
    } else if (sequence === `${ESC}M`) {
      this.moveTo(this.row - 1, this.col); // Reverse line feed.
    }
  }

  /** Applies `input`; returns the unfinished escape left at its end. */
  feed(input: string): string {
    let printable = 0;
    const flush = (end: number) => {
      if (end > printable) this.write(input.slice(printable, end));
    };
    for (let index = 0; index < input.length; index += 1) {
      const code = input.charCodeAt(index);
      if (code === 0x09) {
        // Append ordinary tabs verbatim. Over existing text a tab skips to the next field.
        const appends = () => {
          const length = lineLength(this.lines[this.row] ?? []);
          return this.col >= length || length > MAX_TABBED_REDRAW;
        };
        if (appends()) continue;
        flush(index);
        printable = index;
        if (appends()) continue;
        const text = this.lines[this.row]!.map((run) => run.text).join("");
        // A literal tab in the original line already reaches the next stop.
        let width = toTabStop(this.col, text.slice(0, this.col).lastIndexOf("\t"));
        do {
          const tab = text.slice(this.col, this.col + width).indexOf("\t");
          this.moveTo(this.row, this.col + (tab === -1 ? width : tab + 1));
          width = 8;
          printable++;
        } while (this.col < text.length && input.charCodeAt(printable) === 0x09);
        index = printable - 1;
        continue;
      }
      if (code >= 0x20 && code !== 0x7f && (code < 0x80 || code > 0x9f)) continue;
      flush(index);
      printable = index + 1;
      if (code === 0x0a) this.newline();
      else if (code === 0x0d) this.col = 0;
      else if (code === 0x08) this.col = Math.max(0, this.col - 1);
      else if (code === 0x1b) {
        const length = escapeLength(input, index);
        if (length === -1) {
          const fragment = input.slice(index);
          if (fragment.length <= MAX_PENDING_ESCAPE) return fragment;
          // A long string sequence keeps only its introducer (and a trailing ESC that
          // may start its ST), so the payload stays hidden until it ends.
          if (STRING_SEQUENCE_INTRODUCERS.has(fragment[1]!)) {
            return fragment.slice(0, 2) + (fragment.endsWith(ESC) ? ESC : "");
          }
          // Any other runaway sequence is noise; drop it instead of waiting forever.
          return "";
        }
        this.escape(input.slice(index, index + length));
        index += length - 1;
        printable = index + 1;
      }
      // Other C0, DEL and C1 controls carry no visible text.
    }
    flush(input.length);
    return "";
  }
}

/** The active style at `index` of `text` and where a cut there may safely start. */
function styleAt(text: string, index: number): { readonly start: number; readonly prefix: string } {
  const lineStart = text.lastIndexOf("\n", index - 1) + 1;
  let prefix = "";
  let cursor = lineStart;
  while (cursor < index) {
    const found = text.indexOf(`${ESC}[`, cursor);
    if (found === -1 || found >= index) break;
    const end = text.indexOf("m", found);
    if (end === -1) break;
    if (end >= index) return { start: end + 1, prefix: text.slice(found, end + 1) };
    prefix = text.slice(found, end + 1);
    cursor = end + 1;
  }
  return { start: index, prefix: prefix === sgr("") ? "" : prefix };
}

/** Keeps the last `maxChars`, preferring to start on a fresh line. */
export function terminalOutputTail(
  text: string,
  maxChars: number,
): { readonly text: string; readonly truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false };
  let start = text.length - maxChars;
  const newline = text.indexOf("\n", start);
  // Drop the partial first line unless that would discard most of the tail.
  if (newline !== -1 && newline - start < maxChars / 4) {
    return { text: text.slice(newline + 1), truncated: true };
  }
  // Cutting inside a line: never split an escape, and keep the colour in force.
  const style = styleAt(text, start);
  start = style.start;
  // Never start on a lone low surrogate.
  const first = text.charCodeAt(start);
  if (first >= 0xdc00 && first <= 0xdfff) start += 1;
  return { text: style.prefix + text.slice(start), truncated: true };
}

/**
 * terminalOutputTail of the parts' concatenation, kept as parts. V8 copies a concatenated string
 * the first time it is searched or sliced, so a newline cut slices only the part it lands in.
 */
function terminalOutputTailParts(
  parts: readonly [string, ...Array<string>],
  maxChars: number,
): { readonly parts: readonly [string, ...Array<string>]; readonly truncated: boolean } {
  let total = 0;
  for (const part of parts) total += part.length;
  if (total <= maxChars) return { parts, truncated: false };
  const start = total - maxChars;
  let offset = 0;
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index]!;
    if (offset + part.length > start) {
      const newline = part.indexOf("\n", Math.max(0, start - offset));
      if (newline !== -1) {
        if (offset + newline - start >= maxChars / 4) break;
        return { parts: [part.slice(newline + 1), ...parts.slice(index + 1)], truncated: true };
      }
    }
    offset += part.length;
  }
  return { parts: [terminalOutputTail(parts.join(""), maxChars).text], truncated: true };
}

export function appendTerminalOutput(
  state: TerminalOutputState,
  chunk: string,
  maxChars: number = TERMINAL_OUTPUT_TAIL_CHARS,
): TerminalOutputState {
  const input = state.pending + chunk;
  if (input.length === 0) return state;
  const terminal = new Terminal(state.screen, maxChars);
  const pending = terminal.feed(input);
  let truncated = state.truncated;
  // The window as a whole stays within the tail too: oldest lines scroll out early.
  let windowChars = terminal.lines.reduce((total, line) => total + lineLength(line), 0);
  while (windowChars > maxChars && terminal.row > 0 && terminal.lines.length > 1)
    windowChars -= terminal.scrollOut();
  // Lines below a cursor that moved up can't scroll out; they keep only their ends.
  if (windowChars > maxChars) {
    let budget = maxChars;
    for (let row = 0; row <= terminal.row; row += 1) budget -= lineLength(terminal.lines[row]!);
    for (let row = terminal.row + 1; row < terminal.lines.length; row += 1) {
      const line = terminal.lines[row]!;
      const length = lineLength(line);
      const keep = Math.max(0, Math.min(length, budget));
      if (keep < length) {
        truncated = true;
        terminal.lines[row] = sliceLine(line, length - keep, length);
        if (terminal.saved !== null && terminal.saved.row === row) {
          terminal.saved = {
            ...terminal.saved,
            col: Math.max(0, terminal.saved.col - (length - keep)),
          };
        }
      }
      budget -= keep;
    }
  }
  if (terminal.dropped) truncated = true;
  const settled = terminalOutputTailParts([terminal.settledHead, terminal.settledTail], maxChars);
  const window = terminal.lines.map(serializeLine).join("\n");
  const tail = terminalOutputTailParts([...settled.parts, window], maxChars);
  return {
    text: tail.parts.reduce((text, part) => text + part, ""),
    truncated: truncated || settled.truncated || tail.truncated,
    pending,
    screen: {
      settled: [settled.parts[0], settled.parts[1] ?? ""],
      lines: terminal.lines,
      row: terminal.row,
      col: terminal.col,
      pen: terminal.pen,
      saved: terminal.saved,
    },
  };
}

/**
 * Text that rebuilds `state` when fed to an empty state: the output, then the
 * cursor, style and any unfinished escape. A viewer that starts from it (or
 * resyncs to it) applies later raw chunks exactly as the server does.
 */
export function terminalOutputResumeText(state: TerminalOutputState): string {
  const { screen } = state;
  const lastRow = screen.lines.length - 1;
  // A full live window can hide retained scrollback from the display tail until the next redraw.
  let replay = screen.settled.join("");
  if (replay !== "" && lastRow < LIVE_LINES - 1) {
    // Scroll the history out with blank rows, then clear them before replaying the live window.
    replay += "\n".repeat(LIVE_LINES - 1) + `${ESC}[2J`;
  }
  replay += screen.lines.map(serializeLine).join("\n");
  const up = (row: number) => lastRow - row;
  const goTo = (row: number, col: number) =>
    row > lastRow
      ? `${ESC}[${row + 1};${col + 1}H`
      : (up(row) > 0 ? `${ESC}[${up(row)}A` : "") + `${ESC}[${col + 1}G`;
  let suffix = "";
  if (screen.saved !== null) {
    if (screen.saved.row > lastRow) {
      const extra = screen.saved.row - lastRow;
      suffix +=
        "\n".repeat(extra) +
        `${ESC}[${screen.saved.col + 1}G${ESC}7` +
        `${ESC}[${extra}A${ESC}[${lineLength(screen.lines[lastRow]!) + 2}G${ESC}[J`;
    } else {
      suffix += `${goTo(screen.saved.row, screen.saved.col)}${ESC}7`;
      if (up(screen.saved.row) > 0) suffix += `${ESC}[${up(screen.saved.row)}B`;
    }
  }
  if (
    screen.saved !== null ||
    screen.row !== lastRow ||
    screen.col !== lineLength(screen.lines[screen.row]!)
  ) {
    suffix += goTo(screen.row, screen.col);
  }
  if (screen.pen !== "") suffix += sgr(screen.pen);
  return replay + suffix + state.pending;
}

/** Normalizes a complete output string in one pass. */
export function normalizeTerminalOutput(
  text: string,
  maxChars: number = TERMINAL_OUTPUT_TAIL_CHARS,
): { readonly text: string; readonly truncated: boolean } {
  const state = appendTerminalOutput(EMPTY_TERMINAL_OUTPUT, text, maxChars);
  return { text: state.text, truncated: state.truncated };
}

/** A stretch of shown output with one style. */
export interface TerminalSpan {
  readonly text: string;
  readonly style: TerminalSpanStyle | null;
}

/** A span's style, usable as-is by a web or React Native `style` prop. */
export interface TerminalSpanStyle {
  /** CSS colours, already resolved against the palette. */
  readonly color?: string;
  readonly backgroundColor?: string;
  readonly fontWeight?: "600";
  readonly opacity?: number;
  readonly fontStyle?: "italic";
  readonly textDecorationLine?: "underline" | "line-through" | "underline line-through";
}

/** The 16 standard terminal colours, chosen to stay readable on each app theme. */
export const TERMINAL_PALETTES = {
  dark: [
    "#3b4048",
    "#f47067",
    "#57ab5a",
    "#c69026",
    "#539bf5",
    "#b083f0",
    "#39c5cf",
    "#adbac7",
    "#768390",
    "#ff938a",
    "#6bc46d",
    "#daaa3f",
    "#6cb6ff",
    "#dcbdfb",
    "#56d4dd",
    "#cdd9e5",
  ],
  light: [
    "#24292f",
    "#cf222e",
    "#116329",
    "#7d4e00",
    "#0550ae",
    "#8250df",
    "#1b7c83",
    "#6e7781",
    "#57606a",
    "#a40e26",
    "#1a7f37",
    "#633c01",
    "#0969da",
    "#6639ba",
    "#3192aa",
    "#8c959f",
  ],
} as const;

function xtermColor(index: number, palette: ReadonlyArray<string>): string {
  if (index < 16) return palette[index]!;
  if (index >= 232) {
    const level = 8 + (index - 232) * 10;
    return `rgb(${level},${level},${level})`;
  }
  const cube = index - 16;
  const channel = (value: number) => (value === 0 ? 0 : 55 + value * 40);
  return `rgb(${channel(Math.floor(cube / 36))},${channel(Math.floor(cube / 6) % 6)},${channel(cube % 6)})`;
}

function resolveColor(
  code: string,
  base: number,
  palette: ReadonlyArray<string>,
): string | undefined {
  const parts = code.split(";").map(Number);
  const head = parts[0]!;
  if (head === base + 8) {
    if (parts[1] === 5) return xtermColor(parts[2]!, palette);
    return `rgb(${parts[2]},${parts[3]},${parts[4]})`;
  }
  if (head >= base && head <= base + 7) return palette[head - base];
  if (head >= base + 60 && head <= base + 67) return palette[head - base - 52];
  return undefined;
}

type Rgb = readonly [number, number, number];

/** Reads the `#rrggbb` and `rgb(r,g,b)` colours this module produces. */
function parseCssColor(color: string): Rgb | undefined {
  if (color.startsWith("#") && color.length === 7) {
    return [1, 3, 5].map((offset) =>
      Number.parseInt(color.slice(offset, offset + 2), 16),
    ) as unknown as Rgb;
  }
  const match = /^rgb\((\d+),(\d+),(\d+)\)$/u.exec(color);
  return match === null ? undefined : [Number(match[1]), Number(match[2]), Number(match[3])];
}

function luminance([r, g, b]: Rgb): number {
  const channel = (value: number) => {
    const scaled = value / 255;
    return scaled <= 0.03928 ? scaled / 12.92 : ((scaled + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

function contrastRatio(a: Rgb, b: Rgb): number {
  const [first, second] = [luminance(a), luminance(b)];
  return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
}

const DIM_OPACITY = 0.65;

function spanStyle(pen: string, palette: ReadonlyArray<string>): TerminalSpanStyle | null {
  if (pen === "") return null;
  const attributes = parsePen(pen);
  let color = attributes.fg === "" ? undefined : resolveColor(attributes.fg, 30, palette);
  let backgroundColor = attributes.bg === "" ? undefined : resolveColor(attributes.bg, 40, palette);
  if (attributes.inverse) {
    [color, backgroundColor] = [backgroundColor, color ?? palette[7]];
  }
  // Badges like "PASS" on green assume a terminal's own palette; keep their text readable.
  if (backgroundColor !== undefined) {
    const background = parseCssColor(backgroundColor);
    const foreground = color === undefined ? undefined : parseCssColor(color);
    if (
      background !== undefined &&
      (foreground === undefined || contrastRatio(foreground, background) < 3)
    ) {
      color = luminance(background) > 0.35 ? "#1f2328" : "#ffffff";
    }
  }
  // Opacity would fade the background too; terminals dim only the text.
  const dimmedText =
    attributes.dim && backgroundColor !== undefined && color !== undefined
      ? parseCssColor(color)
      : undefined;
  if (dimmedText !== undefined) color = `rgba(${dimmedText.join(",")},${DIM_OPACITY})`;
  const textDecorationLine = attributes.underline
    ? attributes.strike
      ? "underline line-through"
      : "underline"
    : attributes.strike
      ? "line-through"
      : undefined;
  return {
    ...(color === undefined ? {} : { color }),
    ...(backgroundColor === undefined ? {} : { backgroundColor }),
    ...(attributes.bold ? { fontWeight: "600" } : {}),
    ...(attributes.dim && dimmedText === undefined ? { opacity: DIM_OPACITY } : {}),
    ...(attributes.italic ? { fontStyle: "italic" } : {}),
    ...(textDecorationLine === undefined ? {} : { textDecorationLine }),
  };
}

/**
 * Splits shown output into styled spans for rendering. Past `maxSpans` the rest
 * is one plain span, so a pathological stream of colour changes cannot turn
 * into tens of thousands of DOM or native nodes.
 */
export function terminalOutputSpans(
  text: string,
  palette: ReadonlyArray<string>,
  maxSpans = TERMINAL_OUTPUT_MAX_SPANS,
): ReadonlyArray<TerminalSpan> {
  const spans: Array<TerminalSpan> = [];
  const styles = new Map<string, TerminalSpanStyle | null>();
  let pen = "";
  let cursor = 0;
  const push = (end: number) => {
    if (end <= cursor) return;
    let style = styles.get(pen);
    if (style === undefined) {
      style = spanStyle(pen, palette);
      styles.set(pen, style);
    }
    spans.push({ text: text.slice(cursor, end), style });
  };
  while (cursor < text.length) {
    const escape = text.indexOf(`${ESC}[`, cursor);
    if (escape === -1 || spans.length >= maxSpans) break;
    push(escape);
    const end = text.indexOf("m", escape);
    if (end === -1) break;
    const params = text.slice(escape + 2, end);
    pen = params === "0" ? "" : params.replace(/^0;/u, "");
    cursor = end + 1;
  }
  if (cursor < text.length) {
    if (spans.length >= maxSpans) {
      spans.push({ text: terminalOutputPlainText(text.slice(cursor)), style: null });
    } else {
      push(text.length);
    }
  }
  return spans;
}

const SGR_PATTERN = new RegExp(`${ESC}\\[[0-9;]*m`, "gu");

/** Shown output without its colour codes. */
export function terminalOutputPlainText(text: string): string {
  return text.replace(SGR_PATTERN, "");
}
