/** React Flow moves the viewport in JavaScript, outside the canvas's CSS motion rules. */
export function canvasDuration(ms: number) {
  return window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ? 0 : ms;
}
