/** Window geometry of the live + button, including the keyboard transform. */
export function attachmentMenuLayout(
  anchor: { readonly pageX: number; readonly pageY: number; readonly height: number },
  screen: {
    readonly width: number;
    readonly height: number;
    readonly top: number;
    readonly left: number;
    readonly right: number;
    readonly bottom: number;
  },
  keyboard: number,
) {
  "worklet";
  const leading = screen.left + 12;
  const trailing = screen.width - screen.right - 12;
  const width = Math.max(0, Math.min(290, trailing - leading));
  const left = Math.max(leading, Math.min(anchor.pageX, trailing - width));
  const floor = screen.height - Math.max(keyboard, screen.bottom) - 8;
  const ceiling = screen.top + 8;
  const bottom = Math.min(floor, anchor.pageY - 8);
  const above = Math.max(0, bottom - ceiling);
  const top = Math.max(ceiling, anchor.pageY + anchor.height + 8);
  const below = Math.max(0, floor - top);
  if (above < 180 && below > above)
    return { left, width, top, bottom: undefined, maxHeight: below };
  return { left, width, top: undefined, bottom: screen.height - bottom, maxHeight: above };
}
