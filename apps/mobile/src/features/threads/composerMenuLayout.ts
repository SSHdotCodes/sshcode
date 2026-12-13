/** Window coordinates. Only borrow enough of the title bar for the first three results. */
export function composerMenuLayout(input: {
  readonly composerTop: number;
  readonly headerBottom: number;
  readonly safeTop: number;
  readonly labelHeight: number;
  readonly rowHeights: readonly number[];
}) {
  "worklet";
  const bottom = input.composerTop - 8;
  const safeHeight = Math.max(0, bottom - input.safeTop);
  const available = Math.max(0, bottom - input.headerBottom);
  let height = input.labelHeight;
  for (let index = 0; index < input.rowHeights.length; index++) {
    const next = height + input.rowHeights[index]!;
    if (index >= 3 && next > available) break;
    // If even three won't fit, stop at a whole row where possible.
    if (index > 0 && next > safeHeight) break;
    height = next;
  }
  return { bottom, maxHeight: Math.min(height, safeHeight) };
}
