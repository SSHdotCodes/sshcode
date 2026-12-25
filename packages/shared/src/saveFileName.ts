const MAX_NAME_BYTES = 255;

/**
 * Control characters, unpaired surrogates, line separators, the marks that turn the reading
 * direction, and what a file name may not hold. A turned name can show another ending than it has.
 */
const UNSAFE =
  // oxlint-disable-next-line no-control-regex -- Control characters are what this removes.
  /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069"\\/:*?<>|\ud800-\udfff]/gu;

/** The name a saved copy of `name` gets on any system. Its ending stays as it is. */
export function saveFileName(name: string): string {
  // A long run of spaces pushes the real ending out of sight.
  const clean = name.replace(UNSAFE, "_").replace(/\s+/gu, " ").trim();
  if (/^[._ ]*$/.test(clean)) return "file";
  const encoder = new TextEncoder();
  if (encoder.encode(clean).byteLength <= MAX_NAME_BYTES) return clean;
  const ending = /(?!^)\.[^. ]{1,16}$/u.exec(clean)?.[0] ?? "";
  let room = MAX_NAME_BYTES - encoder.encode(ending).byteLength;
  let stem = "";
  for (const character of clean.slice(0, clean.length - ending.length)) {
    room -= encoder.encode(character).byteLength;
    if (room < 0) break;
    stem += character;
  }
  const truncated = stem.trimEnd() + ending;
  return /^[._ ]*$/.test(truncated) ? "file" : truncated;
}
