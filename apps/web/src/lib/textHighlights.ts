type TextHighlightName =
  | "t3-assistant-citation"
  | "t3-assistant-citation-comment"
  | "t3-thread-find"
  | "t3-thread-find-active";

const painted = new Set<TextHighlightName>();

/**
 * A `::highlight()` rule makes the browser work out a second style for every element it can
 * reach, whether or not anything is highlighted, so recolouring the window for another chat's
 * harness took twice as long. The rules in index.css only apply while this attribute is set.
 */
const sync = () =>
  document.documentElement.toggleAttribute("data-text-highlights", painted.size > 0);

export function setTextHighlight(name: TextHighlightName, highlight: Highlight): void {
  CSS.highlights.set(name, highlight);
  painted.add(name);
  sync();
}

export function deleteTextHighlight(name: TextHighlightName): void {
  CSS.highlights.delete(name);
  if (painted.delete(name)) sync();
}
