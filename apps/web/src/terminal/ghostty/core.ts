import { isMacPlatform } from "../../lib/utils";
import {
  type GhosttyKeyboardLayoutMap,
  ghosttyConsumedMods,
  ghosttyKeyForCode,
  ghosttyUnshiftedCodepoint,
  loadGhosttyKeyboardLayoutMap,
} from "./keyCodes";
import { PtyStream } from "./ptyStream";
import { GhosttyRuntime } from "./runtime";

const GHOSTTY_SUCCESS = 0;
const GHOSTTY_OUT_OF_SPACE = -3;
/**
 * Ghostty counts `max_scrollback` in bytes, whatever its header says. This is the app's own
 * default: about 9,000 rows at 80 columns and 3,700 at 200. Pages are only taken as they fill.
 */
const MAX_SCROLLBACK_BYTES = 10_000_000;
// wasm32 C ABI layout for GhosttyTerminalSelectionFormatOptions at the
// libghostty-vt revision pinned alongside this module.
const SELECTION_FORMAT_OPTIONS_SIZE = 16;
const PALETTE_BYTES = 256 * 3;

const RENDER_DATA = {
  cols: 1,
  rows: 2,
  dirty: 3,
  rowIterator: 4,
  background: 5,
  foreground: 6,
  cursor: 7,
  cursorHasValue: 8,
  cursorStyle: 10,
  cursorVisible: 11,
  cursorBlinking: 12,
  cursorInViewport: 14,
  cursorX: 15,
  cursorY: 16,
} as const;

const ROW_DATA = {
  dirty: 1,
  raw: 2,
  cells: 3,
} as const;

const CELL_DATA = {
  raw: 1,
  style: 2,
  graphemesLength: 3,
  graphemes: 4,
  background: 5,
  foreground: 6,
  selected: 7,
} as const;

// wasm32 arrays for the official row_cells_get_multi API. Optional colors
// come last because an unset color stops the query at that field.
const CELL_QUERY = {
  keys: 0,
  values: 20,
  graphemesLength: 40,
  selected: 44,
  background: 48,
  foreground: 52,
  written: 56,
  size: 60,
} as const;

const RAW_CELL_DATA = {
  wide: 3,
} as const;

export const GHOSTTY_CELL_WIDE = {
  narrow: 0,
  wide: 1,
  spacerTail: 2,
  spacerHead: 3,
} as const;

export interface GhosttyColor {
  readonly r: number;
  readonly g: number;
  readonly b: number;
}

export interface GhosttyTheme {
  readonly foreground: GhosttyColor;
  readonly background: GhosttyColor;
  readonly cursor: GhosttyColor;
  readonly palette?: readonly GhosttyColor[];
  /** CSS color the renderer overlays on selected cells; not sent to Ghostty. */
  readonly selectionBackground?: string;
}

export interface GhosttyCell {
  readonly text: string;
  readonly wide: number;
  readonly foreground: GhosttyColor;
  readonly background: GhosttyColor;
  readonly bold: boolean;
  readonly italic: boolean;
  readonly invisible: boolean;
  readonly strikethrough: boolean;
  readonly overline: boolean;
  readonly underline: boolean;
  readonly selected: boolean;
}

export interface GhosttyRow {
  readonly cells: readonly GhosttyCell[];
  readonly text: string;
  readonly isWrapContinuation: boolean;
  /** Whether this row soft-wraps onto the next row. */
  readonly wrapsToNext: boolean;
}

export interface GhosttySnapshot {
  readonly cols: number;
  readonly rows: number;
  readonly foreground: GhosttyColor;
  readonly background: GhosttyColor;
  readonly cursor: GhosttyColor;
  readonly cursorX: number;
  readonly cursorY: number;
  readonly cursorVisible: boolean;
  readonly cursorBlinking: boolean;
  readonly cursorStyle: number;
  readonly dirtyRows: ReadonlySet<number>;
  readonly rowData: readonly GhosttyRow[];
}

/** Coordinates include scrollback. Either end can be outside the viewport. */
export interface GhosttySelectionRange {
  readonly start: { readonly x: number; readonly y: number };
  readonly end: { readonly x: number; readonly y: number };
}

export interface GhosttyScrollbar {
  readonly total: number;
  readonly offset: number;
  readonly len: number;
}

/** Grid position tagged with its Ghostty coordinate space: 0 active, 1 viewport, 2 screen. */
export interface GhosttyPointInput {
  readonly x: number;
  readonly y: number;
  readonly tag?: 0 | 1 | 2;
}

export interface GhosttyMouseInput {
  readonly action: "press" | "release" | "motion";
  readonly button: number | null;
  readonly mods: number;
  readonly x: number;
  readonly y: number;
  readonly screenWidth: number;
  readonly screenHeight: number;
  readonly cellWidth: number;
  readonly cellHeight: number;
  readonly paddingLeft: number;
  readonly paddingRight: number;
  readonly paddingTop: number;
  readonly paddingBottom: number;
  readonly anyButtonPressed: boolean;
}

const decoder = new TextDecoder();
const encoder = new TextEncoder();

function blend(foreground: GhosttyColor, background: GhosttyColor): GhosttyColor {
  const channel = (front: number, back: number) => Math.floor((front * 155 + back * 100) / 255);
  return {
    r: channel(foreground.r, background.r),
    g: channel(foreground.g, background.g),
    b: channel(foreground.b, background.b),
  };
}

function sameColor(left: GhosttyColor, right: GhosttyColor): boolean {
  return left.r === right.r && left.g === right.g && left.b === right.b;
}

/** Bounds String.fromCodePoint arguments for cells with enormous combining-mark sequences. */
export function ghosttyCellText(
  codepointView: DataView,
  graphemeLength: number,
  byteOffset = 0,
): string {
  if (graphemeLength === 1) return String.fromCodePoint(codepointView.getUint32(byteOffset, true));
  const CHUNK_SIZE = 4_096;
  let text = "";
  for (let start = 0; start < graphemeLength; start += CHUNK_SIZE) {
    const count = Math.min(CHUNK_SIZE, graphemeLength - start);
    const codes = new Array<number>(count);
    for (let index = 0; index < count; index += 1) {
      codes[index] = codepointView.getUint32(byteOffset + (start + index) * 4, true);
    }
    text += String.fromCodePoint(...codes);
  }
  return text;
}

/**
 * On many Mac keyboards Option is how "@", "|" or "\\" is typed, so there it is part of the
 * character and no Alt. Characters beyond ASCII stay Alt chords: a US keyboard has only those.
 */
function isMacOptionCharacter(
  event: KeyboardEvent,
  layoutMap: GhosttyKeyboardLayoutMap | undefined,
): boolean {
  if (!event.altKey || event.ctrlKey || event.metaKey || !/^[!-~]$/u.test(event.key)) return false;
  if (!isMacPlatform(navigator.platform)) return false;
  const plain = layoutMap?.get(event.code) ?? event.code.replace(/^(?:Key|Digit)/u, "");
  return event.key.toLowerCase() !== plain.toLowerCase();
}

/** A cell's share of its row's text: an unwritten cell is a space, half of a wide one nothing. */
export function ghosttyCellRowText(cell: Pick<GhosttyCell, "text" | "wide">): string {
  return cell.text || (cell.wide >= GHOSTTY_CELL_WIDE.spacerTail ? "" : " ");
}

export class GhosttyTerminalCore {
  private readonly runtime: GhosttyRuntime;
  private prompt = 0;
  private promptColumn = 0;
  private previousRow: number | null = null;
  private readonly stream = new PtyStream({
    write: (data) => this.writeRaw(data),
    anchor: (active) => (active ? this.markPrompt() : this.forgetPrompt()),
    size: (cols, rows) => this.followSize(cols, rows),
    redraw: (up, repeated) => {
      if (this.previousRow === null) return;
      const y = this.previousRow;
      if (repeated) {
        // A narrower grid already holds the first row of an exact repeat.
        // Continue below that row only when the program is painting across it.
        if (y >= this.cursorAt("y")) return;
        const row = this.withSelection(
          { x: 0, y, tag: 0 },
          { x: this.grid.cols - 1, y, tag: 0 },
          (ref) => this.formatSelection(ref),
        );
        if (row !== repeated.trimEnd()) return;
        this.writeRaw(`\r\x1b[K\x1b[${y + 2};1H`);
        return;
      }
      const delta = y - this.cursorAt("y");
      if (delta) this.writeRaw(delta > 0 ? "\n".repeat(delta) : `\x1b[${-delta}A`);
      this.writeRaw(`\x1b[${up}A`);
    },
    color: (query) => {
      const [code] = /\d+/.exec(query)!;
      if (code === "996") return this.reply(this.lightOrDark());
      const { r, g, b } = this.color(Number(code) + 8);
      const hex = [r, g, b].map((value) => value.toString(16).padStart(2, "0").repeat(2));
      this.reply(query.replace("?", `rgb:${hex.join("/")}`));
    },
  });
  private local = { cols: 0, rows: 0, cellWidth: 0, cellHeight: 0 };
  private marked: { cols: number; rows: number } | null = null;

  get grid() {
    return this.marked ?? this.local;
  }
  private terminalSlot = 0;
  private terminal = 0;
  private renderStateSlot = 0;
  private renderState = 0;
  private rowIteratorSlot = 0;
  private rowCellsSlot = 0;
  private keyEncoderSlot = 0;
  private keyEncoder = 0;
  private keyEventSlot = 0;
  private keyEvent = 0;
  private mouseEncoderSlot = 0;
  private mouseEncoder = 0;
  private mouseEventSlot = 0;
  private mouseEvent = 0;
  private ptyWriterId = 0;
  private ptyWriter: ((data: string) => void) | null = null;
  private scratch = 0;
  private graphemes = 0;
  private graphemeCapacity = 0;
  private style = 0;
  private cellQuery = 0;
  private scrollbar = 0;
  private rows: GhosttyRow[] = [];
  private disposed = false;
  private keyboardLayoutMap: GhosttyKeyboardLayoutMap | undefined;

  private constructor(runtime: GhosttyRuntime) {
    this.runtime = runtime;
    void loadGhosttyKeyboardLayoutMap().then((layoutMap) => {
      if (!this.disposed) this.keyboardLayoutMap = layoutMap;
    });
  }

  static async create(
    cols: number,
    rows: number,
    cellWidth: number,
    cellHeight: number,
    theme: GhosttyTheme,
    onPtyData: (data: string) => void,
  ): Promise<GhosttyTerminalCore> {
    const core = new GhosttyTerminalCore(await GhosttyRuntime.load());
    try {
      core.initialize(cols, rows, cellWidth, cellHeight, theme, onPtyData);
      return core;
    } catch (error) {
      core.dispose();
      throw error;
    }
  }

  private initialize(
    cols: number,
    rows: number,
    cellWidth: number,
    cellHeight: number,
    theme: GhosttyTheme,
    onPtyData: (data: string) => void,
  ): void {
    const optionsSize = this.runtime.layout("GhosttyTerminalOptions").size;
    const options = this.runtime.alloc(optionsSize);
    this.runtime.setField(options, "GhosttyTerminalOptions", "cols", cols);
    this.runtime.setField(options, "GhosttyTerminalOptions", "rows", rows);
    this.runtime.setField(
      options,
      "GhosttyTerminalOptions",
      "max_scrollback",
      MAX_SCROLLBACK_BYTES,
    );
    this.terminalSlot = this.runtime.allocOpaque();
    const terminalResult = this.runtime.call("ghostty_terminal_new", 0, this.terminalSlot, options);
    this.runtime.free(options, optionsSize);
    this.assertSuccess("ghostty_terminal_new", terminalResult);
    this.terminal = this.runtime.readPointer(this.terminalSlot);
    this.applyDefaultCursorBlink();
    this.ptyWriter = onPtyData;
    this.ptyWriterId = this.runtime.attachPtyWriter(this.terminal, onPtyData);

    this.renderStateSlot = this.runtime.allocOpaque();
    this.assertSuccess(
      "ghostty_render_state_new",
      this.runtime.call("ghostty_render_state_new", 0, this.renderStateSlot),
    );
    this.renderState = this.runtime.readPointer(this.renderStateSlot);

    this.rowIteratorSlot = this.runtime.allocOpaque();
    this.assertSuccess(
      "ghostty_render_state_row_iterator_new",
      this.runtime.call("ghostty_render_state_row_iterator_new", 0, this.rowIteratorSlot),
    );
    this.rowCellsSlot = this.runtime.allocOpaque();
    this.assertSuccess(
      "ghostty_render_state_row_cells_new",
      this.runtime.call("ghostty_render_state_row_cells_new", 0, this.rowCellsSlot),
    );

    this.keyEncoderSlot = this.runtime.allocOpaque();
    this.assertSuccess(
      "ghostty_key_encoder_new",
      this.runtime.call("ghostty_key_encoder_new", 0, this.keyEncoderSlot),
    );
    this.keyEncoder = this.runtime.readPointer(this.keyEncoderSlot);
    this.keyEventSlot = this.runtime.allocOpaque();
    this.assertSuccess(
      "ghostty_key_event_new",
      this.runtime.call("ghostty_key_event_new", 0, this.keyEventSlot),
    );
    this.keyEvent = this.runtime.readPointer(this.keyEventSlot);

    this.mouseEncoderSlot = this.runtime.allocOpaque();
    this.assertSuccess(
      "ghostty_mouse_encoder_new",
      this.runtime.call("ghostty_mouse_encoder_new", 0, this.mouseEncoderSlot),
    );
    this.mouseEncoder = this.runtime.readPointer(this.mouseEncoderSlot);
    this.mouseEventSlot = this.runtime.allocOpaque();
    this.assertSuccess(
      "ghostty_mouse_event_new",
      this.runtime.call("ghostty_mouse_event_new", 0, this.mouseEventSlot),
    );
    this.mouseEvent = this.runtime.readPointer(this.mouseEventSlot);

    this.scratch = this.runtime.alloc(16 + 64);
    const styleSize = this.runtime.layout("GhosttyStyle").size;
    this.style = this.runtime.alloc(styleSize);
    this.runtime.setField(this.style, "GhosttyStyle", "size", styleSize);
    this.cellQuery = this.runtime.alloc(CELL_QUERY.size);
    const queryView = this.runtime.memoryDataView();
    const cellFields = [
      [CELL_DATA.style, this.style],
      [CELL_DATA.graphemesLength, this.cellQuery + CELL_QUERY.graphemesLength],
      [CELL_DATA.selected, this.cellQuery + CELL_QUERY.selected],
      [CELL_DATA.background, this.cellQuery + CELL_QUERY.background],
      [CELL_DATA.foreground, this.cellQuery + CELL_QUERY.foreground],
    ] as const;
    for (const [index, [key, pointer]] of cellFields.entries()) {
      queryView.setUint32(this.cellQuery + CELL_QUERY.keys + index * 4, key, true);
      queryView.setUint32(this.cellQuery + CELL_QUERY.values + index * 4, pointer, true);
    }
    this.scrollbar = this.runtime.alloc(this.runtime.layout("GhosttyTerminalScrollbar").size);
    this.setTheme(theme);
    this.resize(cols, rows, cellWidth, cellHeight);
  }

  write(data: string | Uint8Array): void {
    this.ensureActive();
    this.stream.write(data);
  }

  private followSize(cols: number, rows: number): void {
    this.previousRow = null;
    const widthChanged = cols !== this.grid.cols;
    if (!widthChanged && rows === this.grid.rows) {
      this.marked ??= { cols, rows };
      return;
    }
    const main = widthChanged && !this.isAlternateScreen();
    const editing = main && this.isBracketedPaste();
    if (editing) this.clearEditor();
    const previous = main && !editing ? this.wrappedRows() : null;
    this.resizeGrid(cols, rows);
    this.marked = { cols, rows };
    if (previous !== null) {
      const moved = this.wrappedRows() - previous;
      if (moved) this.previousRow = this.cursorAt("y") - moved;
    }
  }

  /** A tracked cell follows reflow and scrolling, including while the user reads scrollback. */
  private markPrompt(rowsAbove = 0): void {
    this.forgetPrompt();
    if (this.isAlternateScreen()) return;
    const point = this.runtime.alloc(this.runtime.layout("GhosttyPoint").size);
    // Track the active area even while reading scrollback.
    const value = this.runtime.layout("GhosttyPoint").fields.value!;
    this.promptColumn = this.cursorColumn();
    this.runtime.view(point).setUint32(value.offset + 4, this.cursorAt("y") - rowsAbove, true);
    if (
      this.runtime.call("ghostty_terminal_grid_ref_track", this.terminal, point, this.scratch) ===
      GHOSTTY_SUCCESS
    ) {
      this.prompt = this.runtime.readPointer(this.scratch);
    }
    this.runtime.free(point, this.runtime.layout("GhosttyPoint").size);
  }

  // A pending wrap leaves the cursor on the last printed cell.
  private cursorColumn(): number {
    const x = this.cursorAt("x");
    return x === this.grid.cols - 1 &&
      this.runtime.call("ghostty_terminal_get", this.terminal, 5, this.scratch) ===
        GHOSTTY_SUCCESS &&
      this.runtime.memoryBytes()[this.scratch]
      ? x + 1
      : x;
  }

  private cursorAt(axis: "x" | "y"): number {
    this.assertSuccess(
      "ghostty_terminal_get(cursor)",
      this.runtime.call("ghostty_terminal_get", this.terminal, axis === "x" ? 3 : 4, this.scratch),
    );
    return this.runtime.memoryDataView().getUint16(this.scratch, true);
  }

  private rowWraps(y: number, field: 1 | 2): boolean {
    const ref = this.gridRef(0, y, 0);
    try {
      this.assertSuccess(
        "ghostty_grid_ref_row",
        this.runtime.call("ghostty_grid_ref_row", ref, this.scratch),
      );
      const row = this.runtime.memoryDataView().getBigUint64(this.scratch, true);
      this.assertSuccess(
        "ghostty_row_get",
        this.runtime.call("ghostty_row_get", row, field, this.scratch),
      );
      return this.runtime.memoryBytes()[this.scratch] !== 0;
    } finally {
      this.runtime.free(ref, this.runtime.layout("GhosttyGridRef").size);
    }
  }

  /** The editor will move up by its old row count and paint again. Keep
   * those rows in place while the rest of the screen reflows. */
  private clearEditor(): void {
    const y = this.cursorAt("y");
    const anchor = this.promptRow(0);
    let first = anchor === null || anchor > y ? y - this.wrappedRows() : anchor;
    let prefix = anchor === first ? this.promptColumn : 0;
    let last = y;
    while (last + 1 < this.grid.rows && this.rowWraps(last, 1)) last++;

    // At the right margin Readline marks the last output cell before it
    // wraps. Zsh marks the first cell of the continuation instead.
    if (prefix === this.grid.cols && first < y) {
      first++;
      prefix = 0;
    }
    const continued = !prefix && this.rowWraps(first, 2) && this.modeEnabled(7);
    const extraWrap = prefix > 0 && y > first && this.cursorColumn() <= prefix;

    // Clear with a neutral pen. Leave a space in the first editor cell
    // of a continuation so Ghostty tracks the end of the output even
    // when it fills the new width exactly. Never rewrite its last glyph.
    let erase = "\x1b7\x1b[0m";
    for (let row = first; row <= last; row++) {
      const column = row === first ? prefix : 0;
      if (column < this.grid.cols) erase += `\x1b[${row + 1};${column + 1}H\x1b[K`;
    }
    if (continued) erase += `\x1b[${first + 1};1H `;
    if (!continued && !prefix) {
      this.writeRaw(erase + "\x1b8\r");
      return;
    }
    this.writeRaw(erase + `\x1b[${y + 1};1H` + (extraWrap ? "" : "\n"));
    this.writeRaw(`\x1b8\x1b[${this.cursorAt("y") + 1};1H`);
    this.markPrompt(y - first - Number(extraWrap));
  }

  private wrappedRows(): number {
    const y = this.cursorAt("y");
    let first = y;
    while (first > 0 && this.rowWraps(first, 2)) first--;
    return y - first;
  }

  private promptRow(tag: 0 | 2): number | null {
    return this.prompt &&
      this.runtime.call("ghostty_tracked_grid_ref_point", this.prompt, tag, this.scratch) ===
        GHOSTTY_SUCCESS
      ? this.runtime.readField(this.scratch, "GhosttyPointCoordinate", "y")
      : null;
  }

  private forgetPrompt(): void {
    if (this.prompt) this.runtime.call("ghostty_tracked_grid_ref_free", this.prompt);
    this.prompt = 0;
  }

  private writeRaw(data: string | Uint8Array): void {
    if (data.length === 0) return;
    // A key echo fits the small input buffer after the scalar scratch space.
    // Three bytes per UTF-16 code unit suffice even for lone surrogates.
    if (typeof data === "string" && data.length * 3 <= 64) {
      const pointer = this.scratch + 16;
      const { written } = encoder.encodeInto(data, this.runtime.bytes(pointer, 64));
      this.runtime.call("ghostty_terminal_vt_write", this.terminal, pointer, written);
      return;
    }
    const bytes = typeof data === "string" ? encoder.encode(data) : data;
    const pointer = this.runtime.alloc(bytes.length);
    this.runtime.bytes(pointer, bytes.length).set(bytes);
    this.runtime.call("ghostty_terminal_vt_write", this.terminal, pointer, bytes.length);
    this.runtime.free(pointer, bytes.length);
  }

  resetAndWrite(data: string): void {
    this.ensureActive();
    this.forgetPrompt();
    this.stream.reset();
    this.previousRow = null;
    const writer = this.ptyWriter;
    if (this.ptyWriterId !== 0) {
      this.runtime.detachPtyWriter(this.terminal, this.ptyWriterId);
      this.ptyWriterId = 0;
    }
    try {
      // Send RIS through the parser. The reset API alone leaves an
      // incomplete escape or UTF-8 character waiting for the replay.
      this.writeRaw("\x1bc");
      this.applyDefaultCursorBlink();
      if (this.marked) {
        this.marked = null;
        this.resizeGrid(this.local.cols, this.local.rows);
      }
      this.rows = [];
      this.write(data);
    } finally {
      if (writer !== null && !this.disposed) {
        this.ptyWriterId = this.runtime.attachPtyWriter(this.terminal, writer);
      }
    }
  }

  resize(cols: number, rows: number, cellWidth: number, cellHeight: number): void {
    this.ensureActive();
    const metricsChanged =
      this.local.cellWidth !== cellWidth || this.local.cellHeight !== cellHeight;
    this.local = { cols, rows, cellWidth, cellHeight };
    if (!this.marked || metricsChanged) this.resizeGrid(this.grid.cols, this.grid.rows);
  }

  private resizeGrid(cols: number, rows: number): void {
    const { cellWidth, cellHeight } = this.local;
    this.assertSuccess(
      "ghostty_terminal_resize",
      this.runtime.call(
        "ghostty_terminal_resize",
        this.terminal,
        Math.max(1, Math.min(65_535, cols)),
        Math.max(1, Math.min(65_535, rows)),
        Math.max(1, Math.round(cellWidth)),
        Math.max(1, Math.round(cellHeight)),
      ),
    );
  }

  /**
   * Ghostty's built-in default cursor is steady, while the xterm.js renderer
   * this replaced ran with `cursorBlink: true`. Option 23 is the embedder's
   * default blink, which is the state a session starts in and returns to on
   * DECSCUSR reset (CSI 0 q), so programs that ask for a specific cursor
   * through DECSCUSR or DEC mode 12 still win.
   */
  private applyDefaultCursorBlink(): void {
    const blink = this.runtime.alloc(1);
    this.runtime.bytes(blink, 1)[0] = 1;
    this.runtime.call("ghostty_terminal_set", this.terminal, 23, blink);
    this.runtime.free(blink, 1);
  }

  /** What a program in the terminal hears back, never for output shown again. */
  private reply(data: string): void {
    if (this.ptyWriterId !== 0) this.ptyWriter?.(data);
  }

  /** The foreground (18), background (19) or cursor (20) in use, also when a program set it. */
  private color(which: number): GhosttyColor {
    const bytes = this.runtime.bytes(this.scratch, 3).fill(0);
    this.runtime.call("ghostty_terminal_get", this.terminal, which, this.scratch);
    return { r: bytes[0]!, g: bytes[1]!, b: bytes[2]! };
  }

  private lightOrDark(): string {
    const { r, g, b } = this.color(19);
    return `\x1b[?997;${r * 0.3 + g * 0.59 + b * 0.11 > 127 ? 2 : 1}n`;
  }

  setTheme(theme: GhosttyTheme): void {
    this.ensureActive();
    const before = this.lightOrDark();
    const color = this.runtime.alloc(3);
    for (const [option, value] of [
      [11, theme.foreground],
      [12, theme.background],
      [13, theme.cursor],
    ] as const) {
      this.runtime.bytes(color, 3).set([value.r, value.g, value.b]);
      this.runtime.call("ghostty_terminal_set", this.terminal, option, color);
    }
    this.runtime.free(color, 3);
    if (theme.palette) this.setPalette(theme.palette);
    const after = this.lightOrDark();
    if (after !== before && this.modeEnabled(2031)) this.reply(after);
  }

  private setPalette(colors: readonly GhosttyColor[]): void {
    // Ghostty takes all 256 entries; keep its defaults for 16-255.
    const palette = this.runtime.alloc(PALETTE_BYTES);
    this.runtime.call("ghostty_terminal_get", this.terminal, 25, palette);
    const bytes = this.runtime.bytes(palette, PALETTE_BYTES);
    colors.slice(0, 16).forEach((color, index) => {
      bytes.set([color.r, color.g, color.b], index * 3);
    });
    this.runtime.call("ghostty_terminal_set", this.terminal, 14, palette);
    this.runtime.free(palette, PALETTE_BYTES);
  }

  scroll(deltaRows: number): void {
    this.ensureActive();
    const layout = this.runtime.layout("GhosttyTerminalScrollViewport");
    const scroll = this.runtime.alloc(layout.size);
    this.runtime.setField(scroll, "GhosttyTerminalScrollViewport", "tag", 2);
    const value = layout.fields.value!;
    this.runtime.view(scroll + value.offset, value.size).setInt32(0, deltaRows, true);
    this.runtime.call("ghostty_terminal_scroll_viewport", this.terminal, scroll);
    this.runtime.free(scroll, layout.size);
  }

  scrollToBottom(): void {
    this.ensureActive();
    const layout = this.runtime.layout("GhosttyTerminalScrollViewport");
    const scroll = this.runtime.alloc(layout.size);
    this.runtime.setField(scroll, "GhosttyTerminalScrollViewport", "tag", 1);
    this.runtime.call("ghostty_terminal_scroll_viewport", this.terminal, scroll);
    this.runtime.free(scroll, layout.size);
  }

  isViewportActive(): boolean {
    this.ensureActive();
    this.runtime.bytes(this.scratch, 1)[0] = 0;
    return (
      this.runtime.call("ghostty_terminal_get", this.terminal, 32, this.scratch) ===
        GHOSTTY_SUCCESS && this.runtime.bytes(this.scratch, 1)[0] !== 0
    );
  }

  scrollbarState(): GhosttyScrollbar | null {
    this.ensureActive();
    const layout = this.runtime.layout("GhosttyTerminalScrollbar");
    this.runtime.bytes(this.scrollbar, layout.size).fill(0);
    if (
      this.runtime.call("ghostty_terminal_get", this.terminal, 9, this.scrollbar) !==
      GHOSTTY_SUCCESS
    ) {
      return null;
    }
    return {
      total: this.runtime.readField(this.scrollbar, "GhosttyTerminalScrollbar", "total"),
      offset: this.runtime.readField(this.scrollbar, "GhosttyTerminalScrollbar", "offset"),
      len: this.runtime.readField(this.scrollbar, "GhosttyTerminalScrollbar", "len"),
    };
  }

  isMouseTracking(): boolean {
    this.ensureActive();
    this.runtime.bytes(this.scratch, 1)[0] = 0;
    return (
      this.runtime.call("ghostty_terminal_get", this.terminal, 11, this.scratch) ===
        GHOSTTY_SUCCESS && this.runtime.bytes(this.scratch, 1)[0] !== 0
    );
  }

  isMouseAnyEventTracking(): boolean {
    this.ensureActive();
    return this.modeEnabled(1003);
  }

  isAlternateScreen(): boolean {
    this.ensureActive();
    this.runtime.bytes(this.scratch, 4).fill(0);
    return (
      this.runtime.call("ghostty_terminal_get", this.terminal, 6, this.scratch) ===
        GHOSTTY_SUCCESS && this.runtime.view(this.scratch, 4).getUint32(0, true) === 1
    );
  }

  isApplicationCursorKeys(): boolean {
    this.ensureActive();
    return this.modeEnabled(1);
  }

  /** Whether a program asked for Kitty's key reports, which name every modifier. */
  hasKittyKeyboard(): boolean {
    this.ensureActive();
    this.runtime.bytes(this.scratch, 1)[0] = 0;
    return (
      this.runtime.call("ghostty_terminal_get", this.terminal, 8, this.scratch) ===
        GHOSTTY_SUCCESS && this.runtime.bytes(this.scratch, 1)[0] !== 0
    );
  }

  encodeKey(event: KeyboardEvent, action: "press" | "release" = "press"): string {
    this.ensureActive();
    const text = event.key.length === 1 ? event.key : "";
    // Cmd with a letter is a shortcut. The plain encoding drops Cmd and would type the letter.
    if (event.metaKey && text.length > 0 && !this.hasKittyKeyboard()) return "";
    this.runtime.call("ghostty_key_encoder_setopt_from_terminal", this.keyEncoder, this.terminal);
    this.runtime.call(
      "ghostty_key_event_set_action",
      this.keyEvent,
      action === "release" ? 0 : event.repeat ? 2 : 1,
    );
    this.runtime.call("ghostty_key_event_set_key", this.keyEvent, ghosttyKeyForCode(event.code));
    const typedWithOption = isMacOptionCharacter(event, this.keyboardLayoutMap);
    const mods =
      (event.shiftKey && !typedWithOption ? 1 : 0) |
      (event.ctrlKey ? 1 << 1 : 0) |
      (event.altKey && !typedWithOption ? 1 << 2 : 0) |
      (event.metaKey ? 1 << 3 : 0) |
      (event.getModifierState("CapsLock") ? 1 << 4 : 0) |
      (event.getModifierState("NumLock") ? 1 << 5 : 0);
    this.runtime.call("ghostty_key_event_set_mods", this.keyEvent, mods);
    this.runtime.call(
      "ghostty_key_event_set_consumed_mods",
      this.keyEvent,
      ghosttyConsumedMods(event),
    );
    this.runtime.call("ghostty_key_event_set_composing", this.keyEvent, event.isComposing ? 1 : 0);
    this.runtime.call(
      "ghostty_key_event_set_unshifted_codepoint",
      this.keyEvent,
      ghosttyUnshiftedCodepoint(event, this.keyboardLayoutMap),
    );

    const textBytes = encoder.encode(text);
    const textPointer = textBytes.length === 0 ? 0 : this.runtime.alloc(textBytes.length);
    if (textPointer !== 0) this.runtime.bytes(textPointer, textBytes.length).set(textBytes);
    this.runtime.call("ghostty_key_event_set_utf8", this.keyEvent, textPointer, textBytes.length);

    const written = this.runtime.call("ghostty_wasm_alloc_usize");
    const encoded = this.encodeOutput(written, (output, outputSize) =>
      this.runtime.call(
        "ghostty_key_encoder_encode",
        this.keyEncoder,
        this.keyEvent,
        output,
        outputSize,
        written,
      ),
    );
    this.runtime.call("ghostty_wasm_free_usize", written);
    if (textPointer !== 0) this.runtime.free(textPointer, textBytes.length);
    return encoded;
  }

  private modeEnabled(mode: number): boolean {
    this.runtime.bytes(this.scratch, 1)[0] = 0;
    return (
      this.runtime.call("ghostty_terminal_mode_get", this.terminal, mode, this.scratch) ===
        GHOSTTY_SUCCESS && this.runtime.bytes(this.scratch, 1)[0] !== 0
    );
  }

  /** Whether the program asked to hear about focus, as Vim does to read changed files again. */
  isFocusReporting(): boolean {
    this.ensureActive();
    return this.modeEnabled(1004);
  }

  private isBracketedPaste(): boolean {
    return this.modeEnabled(2004);
  }

  encodePaste(data: string): string {
    this.ensureActive();
    const input = encoder.encode(data);
    if (input.length === 0) return "";
    const inputPointer = this.runtime.alloc(input.length);
    this.runtime.bytes(inputPointer, input.length).set(input);
    const bracketed = this.isBracketedPaste();
    const written = this.runtime.call("ghostty_wasm_alloc_usize");
    let encoded = "";
    const sizeResult = this.runtime.call(
      "ghostty_paste_encode",
      inputPointer,
      input.length,
      bracketed ? 1 : 0,
      0,
      0,
      written,
    );
    const outputSize = this.runtime.view(written, 4).getUint32(0, true);
    if (sizeResult === GHOSTTY_OUT_OF_SPACE && outputSize > 0) {
      const output = this.runtime.alloc(outputSize);
      const result = this.runtime.call(
        "ghostty_paste_encode",
        inputPointer,
        input.length,
        bracketed ? 1 : 0,
        output,
        outputSize,
        written,
      );
      const outputLength = this.runtime.view(written, 4).getUint32(0, true);
      encoded =
        result === GHOSTTY_SUCCESS ? decoder.decode(this.runtime.bytes(output, outputLength)) : "";
      this.runtime.free(output, outputSize);
    }
    this.runtime.call("ghostty_wasm_free_usize", written);
    this.runtime.free(inputPointer, input.length);
    return encoded;
  }

  encodeMouse(input: GhosttyMouseInput): string {
    this.ensureActive();
    this.runtime.call(
      "ghostty_mouse_encoder_setopt_from_terminal",
      this.mouseEncoder,
      this.terminal,
    );

    // The encoder takes cells of whole pixels only, so the pointer moves onto such a grid. A
    // program that asked for pixels (DEC 1016) gets the pixels it is at.
    const inPixels = this.modeEnabled(1016);
    const scale = (cell: number) => (inPixels ? 1 : Math.max(1, Math.round(cell)) / cell);
    const scaleX = scale(input.cellWidth);
    const scaleY = scale(input.cellHeight);
    const sizeLayout = this.runtime.layout("GhosttyMouseEncoderSize");
    const size = this.runtime.alloc(sizeLayout.size);
    for (const [field, value] of [
      ["size", sizeLayout.size],
      ["screen_width", input.screenWidth * scaleX],
      ["screen_height", input.screenHeight * scaleY],
      ["cell_width", input.cellWidth * scaleX],
      ["cell_height", input.cellHeight * scaleY],
      ["padding_top", input.paddingTop * scaleY],
      ["padding_bottom", input.paddingBottom * scaleY],
      ["padding_right", input.paddingRight * scaleX],
      ["padding_left", input.paddingLeft * scaleX],
    ] as const) {
      this.runtime.setField(size, "GhosttyMouseEncoderSize", field, Math.max(0, Math.round(value)));
    }
    this.runtime.call("ghostty_mouse_encoder_setopt", this.mouseEncoder, 2, size);
    this.runtime.free(size, sizeLayout.size);

    this.runtime.bytes(this.scratch, 1)[0] = input.anyButtonPressed ? 1 : 0;
    this.runtime.call("ghostty_mouse_encoder_setopt", this.mouseEncoder, 3, this.scratch);
    this.runtime.bytes(this.scratch, 1)[0] = 1;
    this.runtime.call("ghostty_mouse_encoder_setopt", this.mouseEncoder, 4, this.scratch);

    this.runtime.call(
      "ghostty_mouse_event_set_action",
      this.mouseEvent,
      input.action === "press" ? 0 : input.action === "release" ? 1 : 2,
    );
    if (input.button === null) {
      this.runtime.call("ghostty_mouse_event_clear_button", this.mouseEvent);
    } else {
      this.runtime.call("ghostty_mouse_event_set_button", this.mouseEvent, input.button);
    }
    this.runtime.call("ghostty_mouse_event_set_mods", this.mouseEvent, input.mods);
    const positionLayout = this.runtime.layout("GhosttyMousePosition");
    const position = this.runtime.alloc(positionLayout.size);
    const positionView = this.runtime.view(position, positionLayout.size);
    positionView.setFloat32(positionLayout.fields.x!.offset, input.x * scaleX, true);
    positionView.setFloat32(positionLayout.fields.y!.offset, input.y * scaleY, true);
    this.runtime.call("ghostty_mouse_event_set_position", this.mouseEvent, position);
    this.runtime.free(position, positionLayout.size);

    const written = this.runtime.call("ghostty_wasm_alloc_usize");
    const encoded = this.encodeOutput(written, (output, outputSize) =>
      this.runtime.call(
        "ghostty_mouse_encoder_encode",
        this.mouseEncoder,
        this.mouseEvent,
        output,
        outputSize,
        written,
      ),
    );
    this.runtime.call("ghostty_wasm_free_usize", written);
    return encoded;
  }

  setSelection(anchor: GhosttyPointInput, end: GhosttyPointInput): void {
    this.withSelection(anchor, end, (selection) =>
      this.runtime.call("ghostty_terminal_set", this.terminal, 21, selection),
    );
  }

  private withSelection<T>(
    anchor: GhosttyPointInput,
    end: GhosttyPointInput,
    read: (selection: number) => T,
  ): T {
    this.ensureActive();
    const selectionLayout = this.runtime.layout("GhosttySelection");
    const gridRefSize = this.runtime.layout("GhosttyGridRef").size;
    const selection = this.runtime.alloc(selectionLayout.size);
    let start = 0;
    let endRef = 0;
    try {
      this.runtime.setField(selection, "GhosttySelection", "size", selectionLayout.size);
      start = this.gridRef(anchor.x, anchor.y, anchor.tag ?? 1);
      endRef = this.gridRef(end.x, end.y, end.tag ?? 1);
      const startField = selectionLayout.fields.start!;
      const endField = selectionLayout.fields.end!;
      this.runtime
        .bytes(selection + startField.offset, startField.size)
        .set(this.runtime.bytes(start, startField.size));
      this.runtime
        .bytes(selection + endField.offset, endField.size)
        .set(this.runtime.bytes(endRef, endField.size));
      return read(selection);
    } finally {
      this.runtime.free(start, gridRefSize);
      this.runtime.free(endRef, gridRefSize);
      this.runtime.free(selection, selectionLayout.size);
    }
  }

  private rangeFromSelection(selection: number): GhosttySelectionRange | null {
    const { fields } = this.runtime.layout("GhosttySelection");
    const start = this.pointFromGridRef(selection + fields.start!.offset, 2);
    const end = this.pointFromGridRef(selection + fields.end!.offset, 2);
    return start && end ? { start, end } : null;
  }

  /** Ghostty tracks both ends as text reflows or old scrollback is removed. */
  selectionRange(): GhosttySelectionRange | null {
    this.ensureActive();
    const { size } = this.runtime.layout("GhosttySelection");
    const selection = this.runtime.alloc(size);
    try {
      this.runtime.setField(selection, "GhosttySelection", "size", size);
      if (
        this.runtime.call("ghostty_terminal_get", this.terminal, 31, selection) !== GHOSTTY_SUCCESS
      ) {
        return null;
      }
      return this.rangeFromSelection(selection);
    } finally {
      this.runtime.free(selection, size);
    }
  }

  selectAll(): GhosttySelectionRange | null {
    return this.withEntireScreen((selection) => {
      const range = this.rangeFromSelection(selection);
      if (range) this.runtime.call("ghostty_terminal_set", this.terminal, 21, selection);
      return range;
    });
  }

  /** Format the active screen and scrollback without changing the user's selection. */
  historyText(): string {
    return this.withEntireScreen((selection) => this.readSelectionText(selection)) ?? "";
  }

  private withEntireScreen<T>(read: (selection: number) => T): T | null {
    this.ensureActive();
    const layout = this.runtime.layout("GhosttySelection");
    const selection = this.runtime.alloc(layout.size);
    try {
      this.runtime.setField(selection, "GhosttySelection", "size", layout.size);
      if (
        this.runtime.call("ghostty_terminal_select_all", this.terminal, selection) !==
        GHOSTTY_SUCCESS
      ) {
        return null;
      }
      return read(selection);
    } finally {
      this.runtime.free(selection, layout.size);
    }
  }

  selectWord(col: number, row: number): GhosttySelectionRange | null {
    return this.selectAt("word", col, row);
  }

  selectLine(col: number, row: number): GhosttySelectionRange | null {
    return this.selectAt("line", col, row);
  }

  /** Read what a triple click would select without changing the user's selection. */
  lineAt(col: number, row: number) {
    const anchor = this.viewportPointToScreen(col, row);
    const range = anchor && this.selectionBaseAt("line", anchor);
    if (!range) return null;
    const text = this.withSelection(
      { ...range.start, tag: 2 },
      { ...range.end, tag: 2 },
      (selection) => this.readSelectionText(selection),
    );
    return { range, text };
  }

  /** Read the original word or line at a reflowed anchor without replacing the drag selection. */
  selectionBaseAt(mode: "word" | "line", anchor: GhosttySelectionRange["start"]) {
    return this.selectAt(mode, anchor.x, anchor.y, "anchor");
  }

  hyperlinkAt(col: number, row: number): string | null {
    this.ensureActive();
    const ref = this.gridRef(col, row);
    const written = this.runtime.call("ghostty_wasm_alloc_usize");
    const sizeResult = this.runtime.call("ghostty_grid_ref_hyperlink_uri", ref, 0, 0, written);
    const outputSize = this.runtime.view(written, 4).getUint32(0, true);
    let hyperlink: string | null = null;
    if (sizeResult === GHOSTTY_OUT_OF_SPACE && outputSize > 0) {
      const output = this.runtime.alloc(outputSize);
      const result = this.runtime.call(
        "ghostty_grid_ref_hyperlink_uri",
        ref,
        output,
        outputSize,
        written,
      );
      const outputLength = this.runtime.view(written, 4).getUint32(0, true);
      if (result === GHOSTTY_SUCCESS && outputLength > 0) {
        hyperlink = decoder.decode(this.runtime.bytes(output, outputLength));
      }
      this.runtime.free(output, outputSize);
    }
    this.runtime.call("ghostty_wasm_free_usize", written);
    this.runtime.free(ref, this.runtime.layout("GhosttyGridRef").size);
    return hyperlink;
  }

  clearSelection(): void {
    this.ensureActive();
    this.runtime.call("ghostty_terminal_set", this.terminal, 21, 0);
  }

  snapshot(): GhosttySnapshot {
    this.ensureActive();
    this.assertSuccess(
      "ghostty_render_state_update",
      this.runtime.call("ghostty_render_state_update", this.renderState, this.terminal),
    );
    const cols = this.getU16(RENDER_DATA.cols);
    const rowCount = this.getU16(RENDER_DATA.rows);
    const dirty = this.getU32(RENDER_DATA.dirty);
    const foreground = this.getColor(RENDER_DATA.foreground, { r: 229, g: 231, b: 235 });
    const background = this.getColor(RENDER_DATA.background, { r: 0, g: 0, b: 0 });
    const cursorHasValue = this.getBool(RENDER_DATA.cursorHasValue);
    const cursor = cursorHasValue ? this.getColor(RENDER_DATA.cursor, foreground) : foreground;
    const cursorInViewport = this.getBool(RENDER_DATA.cursorInViewport);
    const cursorVisible = this.getBool(RENDER_DATA.cursorVisible) && cursorInViewport;
    const cursorX = cursorInViewport ? this.getU16(RENDER_DATA.cursorX) : -1;
    const cursorY = cursorInViewport ? this.getU16(RENDER_DATA.cursorY) : -1;

    if (this.rows.length !== rowCount || this.rows.some((row) => row.cells.length !== cols)) {
      this.rows = Array.from({ length: rowCount }, () => ({
        cells: Array.from({ length: cols }, () => this.emptyCell(foreground, background)),
        text: "",
        isWrapContinuation: false,
        wrapsToNext: false,
      }));
    }

    const dirtyRows = new Set<number>();
    if (dirty !== 0) {
      this.assertSuccess(
        "ghostty_render_state_get(row iterator)",
        this.runtime.call(
          "ghostty_render_state_get",
          this.renderState,
          RENDER_DATA.rowIterator,
          this.rowIteratorSlot,
        ),
      );
      const iterator = this.runtime.readPointer(this.rowIteratorSlot);
      let rowIndex = 0;
      while (
        rowIndex < rowCount &&
        this.runtime.call("ghostty_render_state_row_iterator_next", iterator) !== 0
      ) {
        const rowDirty = dirty === 2 || this.getRowBool(iterator, ROW_DATA.dirty);
        if (rowDirty) {
          this.rows[rowIndex] = this.readRow(iterator, cols, foreground, background);
          dirtyRows.add(rowIndex);
          this.runtime.memoryBytes()[this.scratch] = 0;
          this.runtime.call("ghostty_render_state_row_set", iterator, 0, this.scratch);
        }
        rowIndex += 1;
      }
      this.runtime.memoryDataView().setUint32(this.scratch, 0, true);
      this.runtime.call("ghostty_render_state_set", this.renderState, 0, this.scratch);
    }

    return {
      cols,
      rows: rowCount,
      foreground,
      background,
      cursor,
      cursorX,
      cursorY,
      cursorVisible,
      cursorBlinking: this.getBool(RENDER_DATA.cursorBlinking),
      cursorStyle: this.getU32(RENDER_DATA.cursorStyle),
      dirtyRows,
      rowData: this.rows,
    };
  }

  selectionText(): string {
    return this.readSelectionText(0);
  }

  private readSelectionText(selection: number): string {
    this.ensureActive();
    // A prompt starting on a soft wrap belongs on a new line in a copy.
    // Format the two ranges separately without changing the live selection.
    const row = this.promptRow(0);
    if (row !== null && this.promptColumn === 0 && this.rowWraps(row, 2)) {
      const boundary = this.promptRow(2);
      const range = selection ? this.rangeFromSelection(selection) : this.selectionRange();
      if (range && boundary !== null) {
        const [start, end] =
          range.start.y < range.end.y ? [range.start, range.end] : [range.end, range.start];
        if (start.y < boundary && end.y >= boundary) {
          const before = this.withSelection(
            { ...start, tag: 2 },
            { x: this.grid.cols - 1, y: boundary - 1, tag: 2 },
            (ref) => this.formatSelection(ref),
          );
          const after = this.withSelection(
            { x: 0, y: boundary, tag: 2 },
            { ...end, tag: 2 },
            (ref) => this.formatSelection(ref),
          );
          return before + "\n" + after;
        }
      }
    }
    return this.formatSelection(selection);
  }

  private formatSelection(selection: number): string {
    const options = this.runtime.alloc(SELECTION_FORMAT_OPTIONS_SIZE);
    const optionsView = this.runtime.view(options, SELECTION_FORMAT_OPTIONS_SIZE);
    optionsView.setUint32(0, SELECTION_FORMAT_OPTIONS_SIZE, true);
    optionsView.setUint32(4, 0, true);
    optionsView.setUint8(8, 1);
    optionsView.setUint8(9, 1);
    optionsView.setUint32(12, selection, true);
    const written = this.runtime.call("ghostty_wasm_alloc_usize");
    const sizeResult = this.runtime.call(
      "ghostty_terminal_selection_format_buf",
      this.terminal,
      options,
      0,
      0,
      written,
    );
    const outputSize = this.runtime.view(written, 4).getUint32(0, true);
    let text = "";
    if (sizeResult === GHOSTTY_OUT_OF_SPACE && outputSize > 0) {
      const output = this.runtime.alloc(outputSize);
      const result = this.runtime.call(
        "ghostty_terminal_selection_format_buf",
        this.terminal,
        options,
        output,
        outputSize,
        written,
      );
      const outputLength = this.runtime.view(written, 4).getUint32(0, true);
      if (result === GHOSTTY_SUCCESS) {
        text = decoder.decode(this.runtime.bytes(output, outputLength));
      }
      this.runtime.free(output, outputSize);
    }
    this.runtime.call("ghostty_wasm_free_usize", written);
    this.runtime.free(options, SELECTION_FORMAT_OPTIONS_SIZE);
    return text;
  }

  viewportPointToScreen(col: number, row: number): { x: number; y: number } | null {
    return this.convertPoint(col, row, 1, 2);
  }

  screenPointToViewport(col: number, row: number): { x: number; y: number } | null {
    return this.convertPoint(col, row, 2, 1);
  }

  private convertPoint(
    col: number,
    row: number,
    fromTag: 1 | 2,
    toTag: 1 | 2,
  ): { x: number; y: number } | null {
    this.ensureActive();
    const ref = this.gridRef(col, row, fromTag);
    const point = this.pointFromGridRef(ref, toTag);
    this.runtime.free(ref, this.runtime.layout("GhosttyGridRef").size);
    return point;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.forgetPrompt();
    if (this.mouseEvent) this.runtime.call("ghostty_mouse_event_free", this.mouseEvent);
    if (this.mouseEncoder) this.runtime.call("ghostty_mouse_encoder_free", this.mouseEncoder);
    if (this.keyEvent) this.runtime.call("ghostty_key_event_free", this.keyEvent);
    if (this.keyEncoder) this.runtime.call("ghostty_key_encoder_free", this.keyEncoder);
    if (this.rowCellsSlot) {
      const cells = this.runtime.readPointer(this.rowCellsSlot);
      if (cells) this.runtime.call("ghostty_render_state_row_cells_free", cells);
    }
    if (this.rowIteratorSlot) {
      const iterator = this.runtime.readPointer(this.rowIteratorSlot);
      if (iterator) this.runtime.call("ghostty_render_state_row_iterator_free", iterator);
    }
    if (this.renderState) this.runtime.call("ghostty_render_state_free", this.renderState);
    if (this.terminal) {
      if (this.ptyWriterId) this.runtime.detachPtyWriter(this.terminal, this.ptyWriterId);
      this.runtime.call("ghostty_terminal_free", this.terminal);
    }
    if (this.style) this.runtime.free(this.style, this.runtime.layout("GhosttyStyle").size);
    if (this.cellQuery) this.runtime.free(this.cellQuery, CELL_QUERY.size);
    if (this.scrollbar) {
      this.runtime.free(this.scrollbar, this.runtime.layout("GhosttyTerminalScrollbar").size);
    }
    if (this.scratch) this.runtime.free(this.scratch, 16 + 64);
    if (this.graphemes) this.runtime.free(this.graphemes, this.graphemeCapacity);
    for (const slot of [
      this.mouseEventSlot,
      this.mouseEncoderSlot,
      this.keyEventSlot,
      this.keyEncoderSlot,
      this.rowCellsSlot,
      this.rowIteratorSlot,
      this.renderStateSlot,
      this.terminalSlot,
    ]) {
      this.runtime.freeOpaque(slot);
    }
  }

  private encodeOutput(
    written: number,
    encode: (output: number, outputSize: number) => number,
  ): string {
    const sizeResult = encode(0, 0);
    const outputSize = this.runtime.view(written, 4).getUint32(0, true);
    if (sizeResult === GHOSTTY_SUCCESS && outputSize === 0) return "";
    if (sizeResult !== GHOSTTY_OUT_OF_SPACE || outputSize === 0) return "";

    const output = this.runtime.alloc(outputSize);
    const result = encode(output, outputSize);
    const outputLength = this.runtime.view(written, 4).getUint32(0, true);
    const encoded =
      result === GHOSTTY_SUCCESS ? decoder.decode(this.runtime.bytes(output, outputLength)) : "";
    this.runtime.free(output, outputSize);
    return encoded;
  }

  private readRow(
    iterator: number,
    cols: number,
    defaultForeground: GhosttyColor,
    defaultBackground: GhosttyColor,
  ): GhosttyRow {
    this.assertSuccess(
      "ghostty_render_state_row_get(raw)",
      this.runtime.call("ghostty_render_state_row_get", iterator, ROW_DATA.raw, this.scratch),
    );
    const rawRow = this.runtime.memoryDataView().getBigUint64(this.scratch, true);
    this.runtime.memoryBytes()[this.scratch + 8] = 0;
    this.assertSuccess(
      "ghostty_row_get(wrap continuation)",
      this.runtime.call("ghostty_row_get", rawRow, 2, this.scratch + 8),
    );
    const isWrapContinuation = this.runtime.memoryBytes()[this.scratch + 8] !== 0;
    this.runtime.memoryBytes()[this.scratch + 8] = 0;
    this.assertSuccess(
      "ghostty_row_get(wrap)",
      this.runtime.call("ghostty_row_get", rawRow, 1, this.scratch + 8),
    );
    const wrapsToNext = this.runtime.memoryBytes()[this.scratch + 8] !== 0;

    this.assertSuccess(
      "ghostty_render_state_row_get(cells)",
      this.runtime.call(
        "ghostty_render_state_row_get",
        iterator,
        ROW_DATA.cells,
        this.rowCellsSlot,
      ),
    );
    const cellsIterator = this.runtime.readPointer(this.rowCellsSlot);
    const { size: styleSize, fields: styleFields } = this.runtime.layout("GhosttyStyle");
    const cellsNext = this.runtime.fn("ghostty_render_state_row_cells_next");
    const cellsGetMulti = this.runtime.fn("ghostty_render_state_row_cells_get_multi");
    const cells: GhosttyCell[] = [];
    while (cells.length < cols && cellsNext(cellsIterator) !== 0) {
      this.runtime.memoryBytes().fill(0, this.style, this.style + styleSize);
      this.runtime.setField(this.style, "GhosttyStyle", "size", styleSize);
      const result = cellsGetMulti(
        cellsIterator,
        5,
        this.cellQuery + CELL_QUERY.keys,
        this.cellQuery + CELL_QUERY.values,
        this.cellQuery + CELL_QUERY.written,
      );
      const queryView = this.runtime.memoryDataView();
      const written = queryView.getUint32(this.cellQuery + CELL_QUERY.written, true);
      if (written < 3) this.assertSuccess("ghostty_render_state_row_cells_get_multi", result);
      const graphemeLength = queryView.getUint32(this.cellQuery + CELL_QUERY.graphemesLength, true);
      const selected = queryView.getUint8(this.cellQuery + CELL_QUERY.selected) !== 0;
      let background =
        written >= 4 ? this.readColor(this.cellQuery + CELL_QUERY.background) : defaultBackground;
      let foreground =
        written === 5
          ? this.readColor(this.cellQuery + CELL_QUERY.foreground)
          : written === 3
            ? this.getCellColor(cellsIterator, CELL_DATA.foreground, defaultForeground)
            : defaultForeground;
      let text = "";
      if (graphemeLength > 0) {
        const bufferSize = graphemeLength * 4;
        if (bufferSize > this.graphemeCapacity) {
          const capacity = Math.max(bufferSize, this.graphemeCapacity * 2);
          const buffer = this.runtime.alloc(capacity);
          this.runtime.free(this.graphemes, this.graphemeCapacity);
          this.graphemes = buffer;
          this.graphemeCapacity = capacity;
        }
        if (
          this.runtime.call(
            "ghostty_render_state_row_cells_get",
            cellsIterator,
            CELL_DATA.graphemes,
            this.graphemes,
          ) === GHOSTTY_SUCCESS
        ) {
          // Byte allocations need not be 4-byte aligned; use DataView instead of Uint32Array.
          text = ghosttyCellText(this.runtime.memoryDataView(), graphemeLength, this.graphemes);
        }
      }
      let wide = 0;
      const previous = cells.at(-1);
      if (text.length === 0 && previous && (previous.text.length > 0 || previous.wide !== 0)) {
        this.assertSuccess(
          "ghostty_render_state_row_cells_get(raw)",
          this.runtime.call(
            "ghostty_render_state_row_cells_get",
            cellsIterator,
            CELL_DATA.raw,
            this.scratch,
          ),
        );
        const rawCell = this.runtime.memoryDataView().getBigUint64(this.scratch, true);
        this.runtime.memoryDataView().setUint32(this.scratch + 8, 0, true);
        this.assertSuccess(
          "ghostty_cell_get(wide)",
          this.runtime.call("ghostty_cell_get", rawCell, RAW_CELL_DATA.wide, this.scratch + 8),
        );
        wide = this.runtime.memoryDataView().getUint32(this.scratch + 8, true);
      }
      // Read the style after allocation and ABI calls, which can grow WASM memory.
      const styleView = this.runtime.memoryDataView();
      if (styleView.getUint8(this.style + styleFields.inverse!.offset) !== 0) {
        [foreground, background] = [background, foreground];
      }
      if (styleView.getUint8(this.style + styleFields.faint!.offset) !== 0) {
        foreground = blend(foreground, background);
      }
      cells.push({
        text,
        wide,
        foreground,
        background,
        bold: styleView.getUint8(this.style + styleFields.bold!.offset) !== 0,
        italic: styleView.getUint8(this.style + styleFields.italic!.offset) !== 0,
        invisible: styleView.getUint8(this.style + styleFields.invisible!.offset) !== 0,
        strikethrough: styleView.getUint8(this.style + styleFields.strikethrough!.offset) !== 0,
        overline: styleView.getUint8(this.style + styleFields.overline!.offset) !== 0,
        underline: styleView.getInt32(this.style + styleFields.underline!.offset, true) !== 0,
        selected,
      });
    }
    while (cells.length < cols) cells.push(this.emptyCell(defaultForeground, defaultBackground));
    return {
      cells,
      text: cells.map(ghosttyCellRowText).join("").trimEnd(),
      isWrapContinuation,
      wrapsToNext,
    };
  }

  private gridRef(col: number, row: number, tag: 0 | 1 | 2 = 1): number {
    const pointLayout = this.runtime.layout("GhosttyPoint");
    const point = this.runtime.alloc(pointLayout.size);
    this.runtime.setField(point, "GhosttyPoint", "tag", tag);
    const pointValue = pointLayout.fields.value!;
    const valueOffset = pointValue.offset;
    const view = this.runtime.view(point + valueOffset, pointValue.size);
    view.setUint16(0, Math.max(0, col), true);
    view.setUint32(4, Math.max(0, row), true);
    const gridRefSize = this.runtime.layout("GhosttyGridRef").size;
    const gridRef = this.runtime.alloc(gridRefSize);
    this.runtime.setField(gridRef, "GhosttyGridRef", "size", gridRefSize);
    const result = this.runtime.call("ghostty_terminal_grid_ref", this.terminal, point, gridRef);
    this.runtime.free(point, pointLayout.size);
    if (result !== GHOSTTY_SUCCESS) {
      this.runtime.free(gridRef, gridRefSize);
      this.assertSuccess("ghostty_terminal_grid_ref", result);
    }
    return gridRef;
  }

  private selectAt(
    mode: "word" | "line",
    col: number,
    row: number,
    target: "viewport" | "anchor" = "viewport",
  ): GhosttySelectionRange | null {
    this.ensureActive();
    const optionsName =
      mode === "word" ? "GhosttyTerminalSelectWordOptions" : "GhosttyTerminalSelectLineOptions";
    const operation =
      mode === "word" ? "ghostty_terminal_select_word" : "ghostty_terminal_select_line";
    const optionsLayout = this.runtime.layout(optionsName);
    const selectionLayout = this.runtime.layout("GhosttySelection");
    const options = this.runtime.alloc(optionsLayout.size);
    let ref = 0;
    let selection = 0;
    let range: GhosttySelectionRange | null = null;
    try {
      this.runtime.setField(options, optionsName, "size", optionsLayout.size);
      ref = this.gridRef(col, row, target === "anchor" ? 2 : 1);
      const refField = optionsLayout.fields.ref!;
      this.runtime
        .bytes(options + refField.offset, refField.size)
        .set(this.runtime.bytes(ref, refField.size));
      selection = this.runtime.alloc(selectionLayout.size);
      this.runtime.setField(selection, "GhosttySelection", "size", selectionLayout.size);
      const result = this.runtime.call(operation, this.terminal, options, selection);
      if (result === GHOSTTY_SUCCESS) {
        range = this.rangeFromSelection(selection);
        if (target === "viewport")
          this.runtime.call("ghostty_terminal_set", this.terminal, 21, selection);
      }
    } finally {
      this.runtime.free(selection, selectionLayout.size);
      this.runtime.free(ref, this.runtime.layout("GhosttyGridRef").size);
      this.runtime.free(options, optionsLayout.size);
    }
    return range;
  }

  private pointFromGridRef(ref: number, tag: 1 | 2): { x: number; y: number } | null {
    const coordinateLayout = this.runtime.layout("GhosttyPointCoordinate");
    const coordinate = this.runtime.alloc(coordinateLayout.size);
    const result = this.runtime.call(
      "ghostty_terminal_point_from_grid_ref",
      this.terminal,
      ref,
      tag,
      coordinate,
    );
    const point =
      result === GHOSTTY_SUCCESS
        ? {
            x: this.runtime.readField(coordinate, "GhosttyPointCoordinate", "x"),
            y: this.runtime.readField(coordinate, "GhosttyPointCoordinate", "y"),
          }
        : null;
    this.runtime.free(coordinate, coordinateLayout.size);
    return point;
  }

  private getU16(data: number): number {
    this.runtime.memoryDataView().setUint16(this.scratch, 0, true);
    this.assertSuccess(
      "ghostty_render_state_get",
      this.runtime.call("ghostty_render_state_get", this.renderState, data, this.scratch),
    );
    return this.runtime.memoryDataView().getUint16(this.scratch, true);
  }

  private getU32(data: number): number {
    this.runtime.memoryDataView().setUint32(this.scratch, 0, true);
    this.assertSuccess(
      "ghostty_render_state_get",
      this.runtime.call("ghostty_render_state_get", this.renderState, data, this.scratch),
    );
    return this.runtime.memoryDataView().getUint32(this.scratch, true);
  }

  private getBool(data: number): boolean {
    this.runtime.memoryBytes()[this.scratch] = 0;
    this.assertSuccess(
      "ghostty_render_state_get",
      this.runtime.call("ghostty_render_state_get", this.renderState, data, this.scratch),
    );
    return this.runtime.memoryBytes()[this.scratch] !== 0;
  }

  private getColor(data: number, fallback: GhosttyColor): GhosttyColor {
    this.runtime.memoryBytes().fill(0, this.scratch, this.scratch + 3);
    const result = this.runtime.call(
      "ghostty_render_state_get",
      this.renderState,
      data,
      this.scratch,
    );
    return result === GHOSTTY_SUCCESS ? this.readColor(this.scratch) : fallback;
  }

  private getRowBool(iterator: number, data: number): boolean {
    this.runtime.memoryBytes()[this.scratch] = 0;
    return (
      this.runtime.call("ghostty_render_state_row_get", iterator, data, this.scratch) ===
        GHOSTTY_SUCCESS && this.runtime.memoryBytes()[this.scratch] !== 0
    );
  }

  private getCellColor(iterator: number, data: number, fallback: GhosttyColor): GhosttyColor {
    this.runtime.memoryBytes().fill(0, this.scratch, this.scratch + 3);
    const result = this.runtime.call(
      "ghostty_render_state_row_cells_get",
      iterator,
      data,
      this.scratch,
    );
    return result === GHOSTTY_SUCCESS ? this.readColor(this.scratch) : fallback;
  }

  private readColor(pointer: number): GhosttyColor {
    const view = this.runtime.memoryDataView();
    return {
      r: view.getUint8(pointer),
      g: view.getUint8(pointer + 1),
      b: view.getUint8(pointer + 2),
    };
  }

  private emptyCell(foreground: GhosttyColor, background: GhosttyColor): GhosttyCell {
    return {
      text: "",
      wide: 0,
      foreground,
      background,
      bold: false,
      italic: false,
      invisible: false,
      strikethrough: false,
      overline: false,
      underline: false,
      selected: false,
    };
  }

  private assertSuccess(operation: string, result: number): void {
    if (result !== GHOSTTY_SUCCESS) throw new Error(`${operation} failed with result ${result}`);
  }

  private ensureActive(): void {
    if (this.disposed) throw new Error("libghostty-vt terminal has been disposed");
  }
}

export function ghosttyColorsEqual(left: GhosttyColor, right: GhosttyColor): boolean {
  return sameColor(left, right);
}
