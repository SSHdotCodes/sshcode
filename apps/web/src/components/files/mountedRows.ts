/** The browser's selection as seen inside shadow trees, if the engine can tell. */
export function composedSelection(doc: Document, shadowRoots: ShadowRoot[]) {
  try {
    return doc.getSelection()?.getComposedRanges({ shadowRoots })[0];
  } catch {
    // Engines without composed ranges keep their own selection and copy.
    return undefined;
  }
}

/**
 * Whether the selection is Select All inside a file's shadow tree. The
 * virtualizer mounts only rows near the viewport, so the browser's own copy
 * would stop at the mounted rows.
 */
export function selectsEveryMountedRow(root: ShadowRoot) {
  const rows = root.querySelectorAll("[data-line]");
  const first = rows[0];
  const last = rows[rows.length - 1];
  if (!first || !last) return false;
  const selected = composedSelection(root.ownerDocument, [root]);
  if (!selected) return false;
  if (!root.contains(selected.startContainer) || !root.contains(selected.endContainer)) {
    return false;
  }
  const range = root.ownerDocument.createRange();
  range.setStart(selected.startContainer, selected.startOffset);
  range.setEnd(selected.endContainer, selected.endOffset);
  // A dragged selection ends inside rows, so it never holds a row's own boundaries.
  return (
    range.comparePoint(first, 0) === 0 && range.comparePoint(last, last.childNodes.length) === 0
  );
}
