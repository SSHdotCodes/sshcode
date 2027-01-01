/** KaTeX puts hidden MathML before the visible equation. A drag up to the
 * first glyph can include that entire hidden copy without selecting a glyph. */
export function trimUnselectedMath(range: Range) {
  const drawing = (node: Node) =>
    (node.nodeType === 1 ? (node as Element) : node.parentElement)?.closest(".katex-html");
  const first = drawing(range.startContainer);
  const last = drawing(range.endContainer);
  if (first === last) return;
  if (first) {
    const tail = range.cloneRange();
    tail.setEnd(first, first.childNodes.length);
    if (!tail.toString()) range.setStartAfter(first.closest("[data-markdown-math]") ?? first);
  }
  if (last && range.endOffset === 0) {
    const head = range.cloneRange();
    head.setStart(last, 0);
    if (!head.toString()) range.setEndBefore(last.closest("[data-markdown-math]") ?? last);
  }
}
