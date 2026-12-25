const OTHER = /[^A-Za-z0-9+/]/g;
const OTHER_URL_SAFE = /[^A-Za-z0-9+/_-]/g;

/**
 * Where the base64 text starting at `from` ends, padding included; `from` when there is none.
 *
 * For image bodies, which can be 14 MB. Never match those with `/^[A-Za-z0-9+/]+$/`: once a process
 * has compiled about 1 MB of patterns, V8 no longer optimizes new ones, and such a pattern then
 * keeps a way back for every character and throws "Maximum call stack size exceeded" from 4 MB on.
 */
export function base64BodyEnd(text: string, from = 0, urlSafe = false): number {
  const other = urlSafe ? OTHER_URL_SAFE : OTHER;
  other.lastIndex = from;
  let end = other.exec(text)?.index ?? text.length;
  if (end === from) return from;
  for (let padding = 0; padding < 2 && text[end] === "="; padding += 1) end += 1;
  return end;
}
