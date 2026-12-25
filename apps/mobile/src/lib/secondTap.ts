const DOUBLE_TAP_MS = 400;
let lastAnswer = 0;

/**
 * For a button that takes its row or card away. The next one moves under the finger at once, so
 * without this the second half of a double tap answers that one too, unread. Ask it once per tap:
 * true means this tap belongs to the one before and does nothing.
 */
export function isSecondTap(): boolean {
  const now = Date.now();
  // Absolute, so that a clock set back never holds buttons for longer.
  const second = Math.abs(now - lastAnswer) < DOUBLE_TAP_MS;
  lastAnswer = now;
  return second;
}
