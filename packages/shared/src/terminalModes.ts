/**
 * Of a program's output only the end is kept. A program that runs for long switches its modes on once,
 * at its start: the second screen, pastes in brackets, arrow keys, the mouse. Without that start, a
 * terminal drawn again from the rest sends the wrong keys and runs a pasted text line by line.
 */

const ESC = "\u001b";
/** As many key levels as the terminal itself keeps per screen. */
const MAX_KEY_LEVELS = 8;
/** Random bytes can name thousands of modes; no program uses this many. */
const MAX_MODES = 64;

const MODE_SEQUENCES =
  // eslint-disable-next-line no-control-regex -- Escape sequences are what this reads.
  /\u001b(?:\[(?:\?[\d;]+[hl]|[><=][\d;]*u|>4(?:;\d*)?m)|[=>c])/g;
// eslint-disable-next-line no-control-regex -- Its rest is in the output that follows.
const UNFINISHED_SEQUENCE = /\u001b(?:\[[\d;:?><=]*)?$/;
const MAX_UNFINISHED = 64;

// eslint-disable-next-line no-control-regex -- As above.
const INSIDE_FULL_SCREEN = /^(?:\u001b\[[\d;?=>]*[hlu])*\u001b\[\?(?:47|1047|1049)h/;
// eslint-disable-next-line no-control-regex -- As above.
const LEAVES_FULL_SCREEN = /\u001b\[\?(?:47|1047|1049)l/;

/**
 * Whether `output`, with the modes ahead of it in front, shows a full-screen program without its start.
 * Such programs draw most of their picture once and then only what changes, so parts of it are missing.
 */
export function lacksStartOfFullScreen(output: string): boolean {
  const start = INSIDE_FULL_SCREEN.exec(output)?.[0];
  return start !== undefined && !LEAVES_FULL_SCREEN.test(output.slice(start.length));
}

/**
 * The modes in force after `text`, as a short text that sets them in a new terminal: put it before the
 * output that follows. `before` is what this returned for the output ahead of `text`.
 */
export function terminalModesAfter(text: string, before = ""): string {
  if (!text.includes(ESC) && !UNFINISHED_SEQUENCE.test(before)) return before;
  const output = before + text;

  // In the order they were last set, which decides between modes that exclude each other.
  const modes = new Map<string, string>();
  let otherScreen = "";
  let otherKeys = "";
  let keyLevels = { main: [0], other: [0] };

  for (const sequence of output.match(MODE_SEQUENCES) ?? []) {
    const last = sequence.at(-1)!;
    if (last === "h" || last === "l") {
      for (const mode of sequence.slice(3, -1).split(";")) {
        if (mode === "47" || mode === "1047" || mode === "1049") {
          otherScreen = last === "l" ? "" : otherScreen || mode;
        } else if (mode !== "" && mode !== "1048") {
          modes.delete(mode);
          modes.set(mode, last);
          if (modes.size > MAX_MODES) modes.delete(modes.keys().next().value!);
        }
      }
    } else if (last === "u") {
      const levels = otherScreen === "" ? keyLevels.main : keyLevels.other;
      const [flags = 0, how] = sequence.slice(3, -1).split(";").map(Number);
      if (sequence[2] === ">") {
        levels.push(flags);
        if (levels.length > MAX_KEY_LEVELS) levels.shift();
      } else if (sequence[2] === "<") {
        levels.splice(Math.max(0, levels.length - (flags || 1)));
        if (levels.length === 0) levels.push(0);
      } else {
        const current = levels.pop()!;
        levels.push(how === 2 ? current | flags : how === 3 ? current & ~flags : flags);
      }
    } else if (last === "m") {
      otherKeys = /;0*m$/.test(sequence) || !sequence.includes(";") ? "" : sequence;
    } else if (last === "c") {
      modes.clear();
      otherScreen = "";
      otherKeys = "";
      keyLevels = { main: [0], other: [0] };
    } else {
      modes.delete("66");
      modes.set("66", last === "=" ? "h" : "l");
    }
  }

  const setKeys = ([lowest, ...pushed]: ReadonlyArray<number>) =>
    (lowest === 0 ? "" : `${ESC}[=${lowest}u`) +
    pushed.map((flags) => `${ESC}[>${flags}u`).join("");
  // Key levels stay with their screen, also while the other one is shown.
  const otherKeyLevels = setKeys(keyLevels.other);
  const screen =
    otherScreen !== ""
      ? `${ESC}[?${otherScreen}h${otherKeyLevels}`
      : otherKeyLevels && `${ESC}[?1049h${otherKeyLevels}${ESC}[?1049l`;
  return (
    setKeys(keyLevels.main) +
    screen +
    Array.from(modes, ([mode, setting]) => `${ESC}[?${mode}${setting}`).join("") +
    otherKeys +
    (UNFINISHED_SEQUENCE.exec(output.slice(-MAX_UNFINISHED))?.[0] ?? "")
  );
}
