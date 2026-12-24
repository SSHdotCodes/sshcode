const MESSAGE_KEYS = ["msg", "message", "summary", "text", "title", "event", "status"];

/**
 * What a log line says to a person. A JSON line gives its message, also when it was cut short, and
 * nothing when it has none; any other line is returned as it is.
 */
export function plainLogLine(line: string): string {
  if (!/^\{\s*"/.test(line)) return line;
  for (const key of MESSAGE_KEYS) {
    const value = new RegExp(`"${key}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)`).exec(line)?.[1];
    const text = value
      ?.replace(/\\[nrt]/g, " ")
      .replace(/\\(["\\/])/g, "$1")
      .replace(/\s+/g, " ")
      .trim();
    if (text) return text;
  }
  return "";
}
