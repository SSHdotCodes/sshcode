/**
 * Claude Code sends a cut-off request when its context holds a raw DEL beside a
 * character JSON escapes (anthropics/claude-code#94055), and every later request
 * of that chat fails. Text bound for Claude swaps each DEL for a space, which
 * keeps lengths and offsets as they were.
 */
export const withoutDeleteCharacters = (text: string): string =>
  text.includes("\u007f") ? text.replaceAll("\u007f", " ") : text;

/** `withoutDeleteCharacters` for UTF-8 bytes, where 0x7f is never part of another character. */
export const withoutDeleteBytes = (bytes: Uint8Array): Uint8Array =>
  bytes.includes(0x7f) ? bytes.map((byte) => (byte === 0x7f ? 0x20 : byte)) : bytes;
