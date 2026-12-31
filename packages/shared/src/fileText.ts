/** How a text file is stored when it is not plain UTF-8. Saving its text as UTF-8 would change it. */
export type OtherTextEncoding = "UTF-16" | "Windows-1252" | "damaged UTF-8";

/** Bytes that no text has: control signs other than white space, bell, backspace and escape. */
const isBinaryByte = (byte: number) => byte < 32 && !(byte >= 7 && byte <= 13) && byte !== 27;

/**
 * The text of a file as people have them: UTF-8, UTF-16 as Windows programs save it, one byte per
 * letter as Excel exports it, or a log with a few broken bytes. Null for anything but text.
 * `truncated` bytes may end in the middle of a letter, which is left out.
 */
export function decodeFileText(
  bytes: Uint8Array,
  truncated = false,
): { readonly text: string; readonly encoding?: OtherTextEncoding } | null {
  const decode = (encoding: string, fatal: boolean) => {
    try {
      return new TextDecoder(encoding, { fatal }).decode(bytes, { stream: truncated });
    } catch {
      // Not its encoding, or one that this device does not know.
      return null;
    }
  };
  const mark = bytes[0] === 0xff && bytes[1] === 0xfe ? "utf-16le" : "utf-16be";
  if (mark === "utf-16le" || (bytes[0] === 0xfe && bytes[1] === 0xff)) {
    const text = decode(mark, true);
    return text === null || text.includes("\0") ? null : { text, encoding: "UTF-16" };
  }
  if (bytes.includes(0)) return null;
  const whole = decode("utf-8", true);
  if (whole !== null) return { text: whole };
  if (bytes.some(isBinaryByte)) return null;
  // One broken byte in a log must not turn every "ü" of it into "Ã¼".
  const repaired = decode("utf-8", false) ?? "";
  let letters = 0;
  let broken = 0;
  for (const letter of repaired) {
    if (letter === "\uFFFD") broken += 1;
    else if (letter > "\x7F") letters += 1;
  }
  if (letters > broken) return { text: repaired, encoding: "damaged UTF-8" };
  const text = decode("windows-1252", false);
  return text === null ? null : { text, encoding: "Windows-1252" };
}
