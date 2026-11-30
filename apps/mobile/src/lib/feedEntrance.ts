// Entering animations must only play for rows born just now — LegendList
// remounts rows when they scroll back into view, and replaying an entrance for
// old content would be its own kind of jank.
const FRESH_ENTRY_WINDOW_MS = 3_000;

export function isFreshTimestamp(input: string, now = Date.now()): boolean {
  const timestamp = Date.parse(input);
  return Number.isFinite(timestamp) && now - timestamp < FRESH_ENTRY_WINDOW_MS;
}

/**
 * Whether an agent reply row fades in. A streaming reply never does: its first paragraph can be
 * taller than the screen, and the feed follows the end, so a fade from transparent would blank
 * the whole feed until it finished. Streamed text appearing is entrance enough.
 */
export function assistantRowEnters(
  message: { readonly createdAt: string; readonly streaming?: boolean | undefined },
  now = Date.now(),
): boolean {
  return message.streaming !== true && isFreshTimestamp(message.createdAt, now);
}
