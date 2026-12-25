/**
 * Remembers what a pure function returned for a text. For parsing names and ids: a catalog
 * lists the same few thousand of them again on every open, keystroke and redraw. Starts over
 * when full, so ids from ever-changing catalogs cannot pile up. A remembered text stays in
 * memory: give `maxChars`, for all of them together, where texts can be long. Never pass a slice
 * of a longer text, which keeps that whole text.
 */
export function memoizeText<T>(
  compute: (text: string) => T,
  limit = 20_000,
  maxChars = Number.POSITIVE_INFINITY,
): (text: string) => T {
  const known = new Map<string, T>();
  let chars = 0;
  return (text) => {
    const cached = known.get(text);
    if (cached !== undefined || known.has(text)) return cached as T;
    const value = compute(text);
    if (text.length > maxChars) return value;
    if (known.size >= limit || chars + text.length > maxChars) {
      known.clear();
      chars = 0;
    }
    known.set(text, value);
    chars += text.length;
    return value;
  };
}
