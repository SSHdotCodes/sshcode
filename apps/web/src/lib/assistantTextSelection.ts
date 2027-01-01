import { fileLinkLabel, splitFilePathPosition } from "@t3tools/shared/fileLinks";
import { fileChipPath } from "./fileChipPath";
import { trimUnselectedMath } from "./mathSelection";
import type { AssistantCitation } from "@t3tools/contracts";
import {
  createAssistantTextSelector,
  findAssistantCitationText,
  type AssistantTextSelector,
} from "@t3tools/shared/assistantCitations";

// The selector math is shared with the phone, which maps native selections to the same offsets.
export { createAssistantTextSelector, findAssistantCitationText };
export type { AssistantTextSelector };

/** Live DOM state for an open comment, never part of a saved citation. */
export type AssistantCitationSourceAnchor = {
  source: HTMLElement;
  range: Range;
  viewport: HTMLElement;
};

export function findAssistantCitationSourceAnchor(
  document: Document,
  citation: AssistantCitation,
): AssistantCitationSourceAnchor | null {
  const source = [
    ...document.querySelectorAll<HTMLElement>("[data-assistant-citation-source]"),
  ].find(
    (element) =>
      element.dataset.assistantCitationSource === citation.messageId &&
      element.dataset.assistantCitationEnvironment === citation.environmentId &&
      element.dataset.assistantCitationThread === citation.threadId,
  );
  const viewport = source?.closest<HTMLElement>("[data-assistant-citation-viewport]");
  if (!source || !viewport) return null;
  const range = resolveAssistantCitationRange(source, citation);
  return range ? { source, range, viewport } : null;
}

const CONTROL_SELECTOR = "button, input, textarea, select, [role=button], [contenteditable]";
const EXCLUDED_SELECTOR = [
  CONTROL_SELECTOR,
  "[hidden], [aria-hidden=true], script, style, template, noscript, svg",
  ".chat-markdown-codeblock-header, .sr-only, [data-footnote-backref]",
  // KaTeX writes the formula twice in MathML. Keep the original TeX annotation.
  ".katex-mathml semantics > :not(annotation)",
].join(", ");
const BLOCK_SELECTOR =
  "address, article, aside, blockquote, dd, div, dl, dt, figcaption, figure, footer, h1, h2, h3, h4, h5, h6, header, hr, li, main, nav, ol, p, pre, section, table, td, th, tr, ul";

type TextChunk = { node: Text; start: number; end: number; chip: boolean };

/**
 * Uses DOM text order, with a line break between HTML blocks and at <br>.
 * A file chip contributes its written path. Older quotes used its displayed text.
 * Controls and subtrees marked hidden/aria-hidden do not contribute. No layout
 * reads, CSS-generated content, or soft-wrap line breaks enter the stream, so
 * reflow cannot move it.
 */
function readAssistantText(
  root: HTMLElement,
  files: "source" | "label" | "short" | "beforeProse" = "source",
) {
  const parts: string[] = [];
  const chunks: TextChunk[] = [];
  let length = 0;
  let separator = false;

  const visit = (node: Node) => {
    if (node.nodeType === 3) {
      const text = node as Text;
      if (text.length === 0) return;
      // Ignore formatting whitespace between blocks. A br and the start of the
      // next text node can both supply the same newline.
      if (
        separator &&
        text.data.includes("\n") &&
        !text.data.trim() &&
        !text.parentElement?.closest("pre")
      )
        return;
      if (separator && length > 0 && !text.data.startsWith("\n") && !parts.at(-1)?.endsWith("\n")) {
        parts.push("\n");
        length += 1;
      }
      separator = false;
      let value = text.data;
      const chip = text.parentElement?.closest("[data-markdown-file-link]");
      if (chip && files !== "label") {
        const path = fileChipPath(chip);
        if (files === "short") value = fileLinkLabel(splitFilePathPosition(path), new Map());
        else if (files === "source" || chip.getAttribute("data-markdown-copy") === path)
          value = path;
      }
      chunks.push({
        node: text,
        start: length,
        end: length + value.length,
        chip: !!chip && files !== "label",
      });
      parts.push(value);
      length += value.length;
      return;
    }
    if (node.nodeType !== 1) return;
    const element = node as Element;
    // File names remain part of the answer when their only action is a menu.
    if (element.matches(EXCLUDED_SELECTOR) && !element.matches("button[data-markdown-file-link]"))
      return;
    const block = element.matches(BLOCK_SELECTOR);
    if (block || element.tagName === "BR") separator = true;
    for (const child of element.childNodes) visit(child);
    if (block) separator = true;
  };

  visit(root);
  return { text: parts.join(""), chunks };
}

function excludedAncestor(node: Node): Element | null {
  const element = node.nodeType === 1 ? (node as Element) : node.parentElement;
  const control = element?.closest(EXCLUDED_SELECTOR);
  return control && !control.matches("button[data-markdown-file-link]") ? control : null;
}

// The user selects KaTeX's drawing, but the quote matches its hidden TeX annotation.
// Include both when capturing or revealing an equation at either end of the range.
function includeDrawnMath(range: Range) {
  const first = range.startContainer.parentElement?.closest("[data-markdown-math] .katex");
  const last = range.endContainer.parentElement?.closest("[data-markdown-math] .katex");
  if (first) range.setStartBefore(first);
  if (last) range.setEndAfter(last);
}

function isUsableRange(root: HTMLElement, range: Range): boolean {
  if (
    range.collapsed ||
    !root.contains(range.startContainer) ||
    !root.contains(range.endContainer) ||
    excludedAncestor(range.startContainer) !== null ||
    excludedAncestor(range.endContainer) !== null
  ) {
    return false;
  }
  // Interior controls are allowed; readAssistantText omits them from the stream.
  return true;
}

function isUnselectable(text: Text): boolean {
  const element = text.parentElement;
  const view = element?.ownerDocument?.defaultView;
  return !!element && !!view && view.getComputedStyle(element).userSelect === "none";
}

function selectedTextBoundary(range: Range, node: Node, last: boolean): Text | null {
  if (!range.intersectsNode(node)) return null;
  if (node.nodeType === 3) {
    const text = node as Text;
    const start = node === range.startContainer ? range.startOffset : 0;
    const end = node === range.endContainer ? range.endOffset : text.length;
    // Triple-click ranges run through unselectable rows (tool calls, timestamps,
    // author headings) into the next response; that text is not selected.
    return start < end && !isUnselectable(text) ? text : null;
  }
  for (
    let child = last ? node.lastChild : node.firstChild;
    child !== null;
    child = last ? child.previousSibling : child.nextSibling
  ) {
    const boundary = selectedTextBoundary(range, child, last);
    if (boundary !== null) return boundary;
  }
  return null;
}

/** Captures the ordered native range, including selections dragged backwards. */
export function captureAssistantTextSelection(
  viewport: HTMLElement,
  selection: Selection | null,
): { source: HTMLElement; selector: AssistantTextSelector; range: Range } | null {
  if (selection === null || selection.isCollapsed || selection.rangeCount !== 1) return null;
  const range = selection.getRangeAt(0).cloneRange();
  trimUnselectedMath(range);
  const first = selectedTextBoundary(range, range.commonAncestorContainer, false);
  const last = selectedTextBoundary(range, range.commonAncestorContainer, true);
  if (first === null || last === null) return null;
  const source = first.parentElement?.closest<HTMLElement>("[data-assistant-citation-source]");
  if (!source || !viewport.contains(source)) return null;

  // Paragraph selection can end at the next block's offset 0 or a parent
  // boundary. Validate the text actually selected, not that empty endpoint.
  range.setStart(first, first === range.startContainer ? range.startOffset : 0);
  range.setEnd(last, last === range.endContainer ? range.endOffset : last.length);
  includeDrawnMath(range);
  if (!isUsableRange(source, range)) return null;

  const stream = readAssistantText(source);
  let rawStart: number | null = null;
  let rawEnd = 0;
  for (const chunk of stream.chunks) {
    if (!range.intersectsNode(chunk.node)) continue;
    const start = !chunk.chip && range.startContainer === chunk.node ? range.startOffset : 0;
    const end =
      !chunk.chip && range.endContainer === chunk.node ? range.endOffset : chunk.end - chunk.start;
    if (start === end) continue;
    rawStart ??= chunk.start + start;
    rawEnd = chunk.start + end;
  }
  if (rawStart === null) return null;
  const selector = createAssistantTextSelector(stream.text, rawStart, rawEnd);
  return selector === null ? null : { source, selector, range };
}

function rawTextOffset(text: string, normalizedOffset: number): number {
  let offset = 0;
  for (const match of text.matchAll(/\s+|\S+/g)) {
    const whitespace = /\s/.test(match[0][0]!);
    const length = whitespace ? 1 : match[0].length;
    if (normalizedOffset <= offset + length) {
      return (
        match.index +
        (whitespace && normalizedOffset > offset ? match[0].length : normalizedOffset - offset)
      );
    }
    offset += length;
  }
  return text.length;
}

/** Resolves against the current DOM without changing the user's selection. */
export function resolveAssistantCitationRange(
  root: HTMLElement,
  selector: AssistantTextSelector,
): Range | null {
  if (excludedAncestor(root) !== null) return null;
  let stream = readAssistantText(root);
  let match = findAssistantCitationText(stream.text, selector);
  // Older quotes used the displayed label, the label without a folder,
  // or a literal path in prose beside an inline code label.
  if (!match && stream.chunks.some((chunk) => chunk.chip)) {
    for (const mode of ["label", "short", "beforeProse"] as const) {
      stream = readAssistantText(root, mode);
      match = findAssistantCitationText(stream.text, selector);
      if (match) break;
    }
  }
  if (match === null) return null;

  const start = rawTextOffset(stream.text, match.start);
  const end = rawTextOffset(stream.text, match.end);
  const first = stream.chunks.find((chunk) => chunk.end > start);
  const last = stream.chunks.findLast((chunk) => chunk.start < end);
  if (first === undefined || last === undefined) return null;

  const range = root.ownerDocument.createRange();
  range.setStart(first.node, first.chip ? 0 : Math.max(0, start - first.start));
  range.setEnd(
    last.node,
    last.chip ? last.node.length : Math.min(last.node.length, end - last.start),
  );
  includeDrawnMath(range);
  return isUsableRange(root, range) ? range : null;
}
