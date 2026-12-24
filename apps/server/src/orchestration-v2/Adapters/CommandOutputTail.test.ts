import { appendTerminalOutput, EMPTY_TERMINAL_OUTPUT } from "@t3tools/shared/terminalOutput";
import { describe, expect, it } from "vite-plus/test";

import { CommandOutputTail } from "./CommandOutputTail.ts";

// Seeded, so a failure repeats.
const random = (seed: number) => {
  let state = seed;
  return () => {
    state = (state * 1_103_515_245 + 12_345) & 0x7fffffff;
    return state / 0x7fffffff;
  };
};

/** Invented terminal output: words, line ends, colours and cursor moves, `size` chunks of it. */
const chunks = (seed: number, size: number, longest: number) => {
  const next = random(seed);
  const pieces = ["\n", "\r", "\r\n", "\u001b[K", "\u001b[J", "\u001b[2J", "\u001b7", "\u001b8"];
  return Array.from({ length: size }, () => {
    const roll = next();
    if (roll < 0.6) return "word ".repeat(1 + Math.floor(next() * longest));
    if (roll < 0.7) return `\u001b[${Math.floor(next() * 70)}A`;
    // Half an escape sequence: the next chunk finishes it.
    if (roll < 0.75) return `\u001b[3${Math.floor(next() * 8)}`;
    if (roll < 0.8) return "m";
    return pieces[Math.floor(next() * pieces.length)]!;
  });
};

describe("CommandOutputTail", () => {
  it.each([
    ["short output", 200, 10],
    ["output that ends near the tail's length", 60, 700],
    ["output far longer than the tail", 300, 900],
  ])("reads the same as normalizing every chunk as it arrives: %s", (_name, size, longest) => {
    for (let seed = 1; seed <= 12; seed += 1) {
      const output = chunks(seed, size, longest);
      const unread = new CommandOutputTail();
      const readOften = new CommandOutputTail();
      let expected = EMPTY_TERMINAL_OUTPUT;
      for (const [index, chunk] of output.entries()) {
        expected = appendTerminalOutput(expected, chunk);
        unread.append(chunk);
        readOften.append(chunk);
        if (index % 7 === 0) expect(readOften.read()).toEqual(expected);
      }
      expect(unread.read()).toEqual(expected);
      expect(readOften.read()).toEqual(expected);
    }
  });
});
