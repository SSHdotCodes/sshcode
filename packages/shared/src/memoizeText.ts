/**
 * Remembers what a pure function returned for a text. For parsing names and ids: a catalog
 * lists the same few thousand of them again on every open, keystroke and redraw. Starts over
 * when full, so ids from ever-changing catalogs cannot pile up.
 */
export function memoizeText<T>(compute: (text: string) => T, limit = 20_000): (text: string) => T {
  const known = new Map<string, T>();
  return (text) => {
    const cached = known.get(text);
    if (cached !== undefined || known.has(text)) return cached as T;
    const value = compute(text);
    if (known.size >= limit) known.clear();
    known.set(text, value);
    return value;
  };
}
