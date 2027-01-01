import { fileChipPath } from "./lib/fileChipPath";
import { trimUnselectedMath } from "./lib/mathSelection";

/**
 * Converts a DOM selection inside rendered chat markdown back into markdown
 * source so highlight-and-copy keeps formatting (links, emphasis, lists,
 * fences, tables) instead of flattening to plain text. The `text/plain`
 * clipboard flavor carries the markdown; `text/html` carries a sanitized
 * copy of the rendered fragment for rich-paste targets.
 */

const SKIPPED_TAGS = new Set(["BUTTON", "INPUT", "SCRIPT", "STYLE", "TEMPLATE"]);
const SKIPPED_CLASS_NAMES = ["select-none", "sr-only"];
const SANITIZED_HTML_SELECTOR = [
  "button",
  "input",
  "script",
  "style",
  "svg",
  '[aria-hidden="true"]',
  '[data-markdown-copy=""]',
  ...SKIPPED_CLASS_NAMES.map((className) => `.${className}`),
].join(", ");

export interface MarkdownClipboardPayload {
  text: string;
  html: string;
}

function isSkippedElement(element: Element): boolean {
  if (SKIPPED_TAGS.has(element.tagName) || element.localName === "svg") return true;
  if (element.getAttribute("aria-hidden") === "true") return true;
  return SKIPPED_CLASS_NAMES.some((className) => element.classList.contains(className));
}

/** Hoists surrounding whitespace outside the markers: "` bold `" → " **bold** ". */
function wrapInlineMarker(content: string, marker: string): string {
  const trimmedStart = content.trimStart();
  if (!trimmedStart) return content;
  const leading = content.slice(0, content.length - trimmedStart.length);
  const core = trimmedStart.trimEnd();
  const trailing = trimmedStart.slice(core.length);
  return `${leading}${marker}${core}${marker}${trailing}`;
}

/**
 * A code element whose pre wrapper fell outside the copied range is still
 * block code, recognizable by its highlighter line spans or embedded
 * newlines. Wrapping it like inline code produces backtick-surrounded
 * shell commands on paste.
 */
function isBlockCodeElement(element: Element, content: string): boolean {
  if (content.includes("\n")) return true;
  for (const child of element.childNodes) {
    if (child.nodeType === Node.ELEMENT_NODE && (child as Element).classList.contains("line")) {
      return true;
    }
  }
  return false;
}

function wrapInlineCode(code: string): string {
  const longestRun = [...(code.match(/`+/g) ?? [])].reduce(
    (max, run) => Math.max(max, run.length),
    0,
  );
  const fence = "`".repeat(Math.max(1, longestRun + (longestRun > 0 ? 1 : 0)));
  // CommonMark strips one edge space from content that has both and isn't all spaces.
  const spaceEdges = code.startsWith(" ") && code.endsWith(" ") && /[^ ]/.test(code);
  const pad = spaceEdges || code.startsWith("`") || code.endsWith("`") ? " " : "";
  return `${fence}${pad}${code}${pad}${fence}`;
}

function codeFenceFor(code: string): string {
  const longestRun = [...(code.match(/`{3,}/g) ?? [])].reduce(
    (max, run) => Math.max(max, run.length),
    0,
  );
  return "`".repeat(Math.max(3, longestRun + 1));
}

function resolveCodeBlockLanguage(pre: Element): string | null {
  const declared =
    pre.closest("[data-language]")?.getAttribute("data-language") ??
    /(?:^|\s)language-(\S+)/.exec(pre.querySelector("code")?.className ?? "")?.[1] ??
    null;
  return declared && declared !== "text" ? declared : null;
}

function serializeCodeBlock(pre: Element): string {
  const code = (pre.textContent ?? "").replace(/\n$/, "");
  const fence = codeFenceFor(code);
  const language = resolveCodeBlockLanguage(pre);
  const title = pre.closest("[data-fence-title]")?.getAttribute("data-fence-title");
  const info = title ? `${language ?? "text"} title="${title}"` : (language ?? "");
  return `${fence}${info}\n${code}\n${fence}\n\n`;
}

function serializeTableCell(cell: Element): string {
  return serializeChildren(cell).replace(/\n+/g, " ").trim().replaceAll("|", "\\|");
}

function tableSeparatorFor(headerCells: Element[]): string {
  const markers = headerCells.map((cell) => {
    const align = (cell as HTMLElement).style?.textAlign ?? cell.getAttribute("align") ?? "";
    if (align === "center") return ":---:";
    if (align === "right") return "---:";
    return "---";
  });
  return `| ${markers.join(" | ")} |`;
}

// Footers render after the body even when the source puts them first.
function tableRows(table: Element): Element[] {
  return [
    ...table.querySelectorAll(":scope > thead > tr, :scope > tbody > tr, :scope > tr"),
    ...table.querySelectorAll(":scope > tfoot > tr"),
  ];
}

function serializeTable(table: Element): string {
  const rows = tableRows(table);
  if (rows.length === 0) return "";
  const lines: string[] = [];
  let emittedSeparator = false;
  for (const row of rows) {
    const cells = [...row.children].filter(
      (cell) => cell.tagName === "TH" || cell.tagName === "TD",
    );
    if (cells.length === 0) continue;
    lines.push(`| ${cells.map((cell) => serializeTableCell(cell)).join(" | ")} |`);
    if (!emittedSeparator) {
      lines.push(tableSeparatorFor(cells));
      emittedSeparator = true;
    }
  }
  return `${lines.join("\n")}\n\n`;
}

const TASK_BOX = ':scope > input[type="checkbox"], :scope > p > input[type="checkbox"]';

function serializeListItem(item: Element, ordered: boolean, index: number): string {
  const checkbox = item.querySelector(TASK_BOX);
  const task = checkbox ? `[${(checkbox as HTMLInputElement).checked ? "x" : " "}] ` : "";
  const marker = ordered ? `${index}. ` : "- ";
  // Tight list items (no paragraph children) keep nested lists on adjacent lines.
  const content = tidyMarkdown(serializeChildren(item), item.querySelector(":scope > p") ? 1 : 0);
  const continuationIndent = " ".repeat(marker.length);
  const [first = "", ...rest] = content.split("\n");
  return [
    `${marker}${task}${first}`,
    ...rest.map((line) => (line.length > 0 ? `${continuationIndent}${line}` : line)),
  ].join("\n");
}

/** A list's items with the numbers an ordered list shows: from `start`, reset by each `value`. */
function numberedListItems(list: Element): { item: Element; number: number }[] {
  const start = Number.parseInt(list.getAttribute("start") ?? "1", 10);
  let next = Number.isNaN(start) ? 1 : start;
  return [...list.children]
    .filter((child) => child.tagName === "LI")
    .map((item) => {
      const value = Number.parseInt(item.getAttribute("value") ?? "", 10);
      if (!Number.isNaN(value)) next = value;
      return { item, number: next++ };
    });
}

function serializeList(list: Element, ordered: boolean): string {
  const items = numberedListItems(list);
  if (items.length === 0) return "";
  return `${items.map(({ item, number }) => serializeListItem(item, ordered, number)).join("\n")}\n\n`;
}

function serializeBlockquote(quote: Element): string {
  const content = tidyMarkdown(serializeChildren(quote));
  return content ? quoteLines(content) : "";
}

function quoteLines(content: string): string {
  const quoted = content
    .split("\n")
    .map((line) => (line.length > 0 ? `> ${line}` : ">"))
    .join("\n");
  return `${quoted}\n\n`;
}

/** A `> [!NOTE]` box: its title is drawn by the app, so the marker line takes its place. */
function serializeAlert(alert: Element, kind: string): string {
  const firstChild = alert.children[0];
  const title = firstChild?.getAttribute("data-thread-find-ignore") === "true" ? firstChild : null;
  const body = [...alert.childNodes].filter((child) => child !== title);
  const content = tidyMarkdown(body.map(serializeNode).join(""));
  if (!title) return content ? quoteLines(content) : "";
  return quoteLines(content ? `[!${kind.toUpperCase()}]\n${content}` : `[!${kind.toUpperCase()}]`);
}

function serializeDetails(details: Element): string {
  const summary = details
    .querySelector(":scope > [data-markdown-details-summary]")
    ?.textContent?.trim();
  const contentNode = details.querySelector(":scope > * [data-markdown-details-content]");
  if (summary === undefined) return contentNode ? serializeChildren(contentNode) : "";
  const content = contentNode ? serializeChildren(contentNode).trim() : "";
  const open = details.getAttribute("data-markdown-details-open") === "true" ? " open" : "";
  return `<details${open}>\n<summary>${summary}</summary>${content ? `\n\n${content}` : ""}\n</details>\n\n`;
}

/** The label in a footnote's id or link, such as `1` in `user-content-fn-1`. */
function footnoteLabel(reference: string | null): string {
  const label = /^#?(?:user-content-)*fn-(.+)$/.exec(reference ?? "")?.[1] ?? "";
  try {
    return decodeURIComponent(label);
  } catch {
    return label;
  }
}

/** The notes under a message, as the `[^1]: …` definitions they are written as. */
function serializeFootnotes(section: Element): string {
  return [...section.querySelectorAll(":scope > ol > li")]
    .map((note) => {
      const [first = "", ...rest] = tidyMarkdown(serializeChildren(note)).split("\n");
      return [
        `[^${footnoteLabel(note.id)}]: ${first}`,
        ...rest.map((line) => line && `    ${line}`),
      ]
        .join("\n")
        .concat("\n\n");
    })
    .join("");
}

function serializeAnchor(anchor: Element): string {
  const markdownCopy = anchor.getAttribute("data-markdown-copy");
  if (markdownCopy !== null) return markdownCopy;
  if (anchor.hasAttribute("data-footnote-backref")) return "";
  if (anchor.hasAttribute("data-footnote-ref"))
    return `[^${footnoteLabel(anchor.getAttribute("href"))}]`;
  const content = serializeChildren(anchor);
  const href = anchor.getAttribute("href") ?? "";
  if (!/^https?:\/\//i.test(href)) return content;
  const label = content.trim();
  if (!label) return "";
  if (label === href) return href;
  return `[${label}](${href})`;
}

// A compact HTML list or quote may put a block directly after text.
const LINE_START_TAGS = new Set(["BLOCKQUOTE", "HR", "OL", "P", "PRE", "TABLE", "UL"]);
function startsLine(node: Node): boolean {
  if (node.nodeType !== Node.ELEMENT_NODE) return false;
  const tag = (node as Element).tagName;
  return LINE_START_TAGS.has(tag) || /^H[1-6]$/.test(tag);
}

function serializeChildren(node: Node): string {
  let out = "";
  for (const child of node.childNodes) {
    const next = serializeNode(child);
    if (next && out && !out.endsWith("\n") && startsLine(child)) out += "\n\n";
    out += next;
  }
  return out;
}

function serializeNode(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) {
    let text = node.textContent ?? "";
    // The renderer writes a line break as `<br>` plus a newline; both are one break.
    if ((node.previousSibling as Element | null)?.tagName === "BR") text = text.replace(/^\n/, "");
    // Inter-block formatting whitespace from the renderer collapses to a
    // newline; real inline whitespace passes through untouched.
    if (text.includes("\n") && text.trim().length === 0) return "\n";
    return text;
  }
  if (node.nodeType !== Node.ELEMENT_NODE) return "";
  const element = node as Element;
  if (element.hasAttribute("data-markdown-details")) {
    return serializeDetails(element);
  }
  const markdownCopy = element.getAttribute("data-markdown-copy");
  if (markdownCopy !== null) return markdownCopy;
  if (isSkippedElement(element)) return "";

  const headingLevel = /^H([1-6])$/.exec(element.tagName)?.[1];
  if (headingLevel) {
    return `${"#".repeat(Number(headingLevel))} ${serializeChildren(element).trim()}\n\n`;
  }

  switch (element.tagName) {
    case "BR":
      // A table row is one line, so a cell's line break stays written as one.
      return element.closest("td, th") ? "<br>" : "\n";
    case "HR":
      return "---\n\n";
    case "P":
      return `${serializeChildren(element).trim()}\n\n`;
    case "PRE":
      return serializeCodeBlock(element);
    case "CODE": {
      const content = element.textContent ?? "";
      if (content === "") return "";
      return isBlockCodeElement(element, content) ? content : wrapInlineCode(content);
    }
    case "STRONG":
    case "B":
      return wrapInlineMarker(serializeChildren(element), "**");
    case "EM":
    case "I":
      return wrapInlineMarker(serializeChildren(element), "*");
    case "DEL":
    case "S":
      return wrapInlineMarker(serializeChildren(element), "~~");
    case "A":
      return serializeAnchor(element);
    case "IMG": {
      const alt = element.getAttribute("alt") ?? "";
      const src = element.getAttribute("src") ?? "";
      return alt && src ? `![${alt}](${src})` : "";
    }
    case "UL":
      return serializeList(element, false);
    case "OL":
      return serializeList(element, true);
    case "BLOCKQUOTE":
      return serializeBlockquote(element);
    case "TABLE":
      return serializeTable(element);
    // The tag keeps 10<sup>6</sup> from copying as 106; a footnote's number writes itself.
    case "SUP":
    case "SUB": {
      const content = serializeChildren(element);
      const tag = element.localName;
      return !content || content.startsWith("[^") ? content : `<${tag}>${content}</${tag}>`;
    }
    case "DIV":
    case "SECTION":
    case "ARTICLE": {
      const alert = element.getAttribute("data-markdown-alert");
      if (alert) return serializeAlert(element, alert);
      if (element.hasAttribute("data-footnotes")) return serializeFootnotes(element);
      const content = serializeChildren(element);
      return content && !content.endsWith("\n") ? `${content}\n` : content;
    }
    default:
      return serializeChildren(element);
  }
}

/**
 * Tracks whether a fragment carries exactly one code block and nothing else a
 * reader would see.
 */
interface SoleCodeBlockScan {
  pre: Element | null;
  other: boolean;
}

function scanForSoleCodeBlock(node: Node, scan: SoleCodeBlockScan): void {
  for (const child of node.childNodes) {
    if (scan.other) return;
    if (child.nodeType === Node.TEXT_NODE) {
      if ((child.textContent ?? "").trim().length > 0) scan.other = true;
      continue;
    }
    if (child.nodeType !== Node.ELEMENT_NODE) continue;
    const element = child as Element;
    // Mirrors serializeNode's order: an element carrying markdown of its own
    // still contributes it even when its tag is otherwise skipped, as a file
    // chip rendered as a button does.
    if (element.hasAttribute("data-markdown-details")) {
      scan.other = true;
      continue;
    }
    const markdownCopy = element.getAttribute("data-markdown-copy");
    if (markdownCopy !== null) {
      if (markdownCopy.trim().length > 0) scan.other = true;
      continue;
    }
    if (isSkippedElement(element)) continue;
    if (element.tagName === "PRE") {
      if (scan.pre) scan.other = true;
      else scan.pre = element;
      continue;
    }
    if (element.tagName === "IMG" || element.tagName === "HR") {
      scan.other = true;
      continue;
    }
    if (element.tagName === "LI") {
      // serializeListItem emits a marker ("- ", "1. ", "[x] ") for every item,
      // so an item that does not hold the block carries content of its own even
      // when it renders no text. An item that wraps the block is just the
      // structure around it, and a pre-only selection would drop the marker too.
      const preBeforeItem = scan.pre;
      scanForSoleCodeBlock(element, scan);
      if (!scan.other && scan.pre === preBeforeItem) scan.other = true;
      continue;
    }
    scanForSoleCodeBlock(element, scan);
  }
}

/**
 * A drag that ends on a block's final newline pulls the closing `pre` into the
 * range, so the fragment holds the whole block even though the user only
 * highlighted code. Re-fencing that pastes stray backticks, so a fragment whose
 * only visible content is one code block copies as plain code, matching a
 * selection that never left the `pre`.
 */
function soleCodeBlock(container: Node): Element | null {
  const scan: SoleCodeBlockScan = { pre: null, other: false };
  scanForSoleCodeBlock(container, scan);
  return scan.other ? null : scan.pre;
}

const FENCE_LINE =
  /^[ \t>]*(?:(?:[-*+]|\d+\.)[ \t]+(?:\[[ x]\][ \t]+)?(?:>[ \t]*)*)*(`{3,})([^`]*)$/;

function trimTrailingSpaces(line: string): string {
  let end = line.length;
  while (end > 0 && (line[end - 1] === " " || line[end - 1] === "\t")) end -= 1;
  return end === line.length ? line : line.slice(0, end);
}

/**
 * Keeps at most `maxBlankLines` blank lines in a row and drops trailing spaces, both only
 * outside fenced code: a blank line inside a code block is part of the code.
 */
function tidyMarkdown(markdown: string, maxBlankLines = 1): string {
  const lines: string[] = [];
  let fence: string | null = null;
  let blankLines = 0;
  for (const line of markdown.split("\n")) {
    const [, run, info] = line.includes("```") ? (FENCE_LINE.exec(line) ?? []) : [];
    if (fence !== null) {
      lines.push(line);
      if (run && !info?.trim() && run.length >= fence.length) fence = null;
      continue;
    }
    fence = run ?? null;
    const text = trimTrailingSpaces(line);
    blankLines = text ? 0 : blankLines + 1;
    if (blankLines <= maxBlankLines) lines.push(text);
  }
  return lines.join("\n").trim();
}

export function serializeRenderedMarkdownFragment(container: Node): string {
  const codeBlock = soleCodeBlock(container);
  if (codeBlock) return (codeBlock.textContent ?? "").replace(/\n$/, "");
  return tidyMarkdown(serializeChildren(container));
}

export function serializeTableElementToMarkdown(table: Element): string {
  return serializeTable(table).trim();
}

function mathSourceElement(wrapper: Element): Element {
  const code = document.createElement("code");
  code.textContent = wrapper.getAttribute("data-markdown-copy") ?? "";
  return code;
}

/** A cell's text on one line, with each formula as its TeX. */
function csvCellText(cell: Element): string {
  const parts: string[] = [];
  collectHtmlCellText(cell, parts);
  // Collapse prose before turning preformatted spaces back into ordinary ones.
  return parts
    .join("")
    .replaceAll(CELL_BLOCK_EDGE, " ")
    .replaceAll(CELL_LINE_BREAK, " ")
    .replace(COLLAPSIBLE_WHITESPACE, " ")
    .replace(/^ | $/g, "")
    .replaceAll(INLINE_CODE_SPACE, " ")
    .replaceAll("\u00a0", " ");
}

function csvCell(value: string): string {
  return /[",\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value;
}

export function serializeTableElementToCsv(table: Element): string {
  // Spanned slots stay as empty fields, so values after a span stay under their headers.
  return tableGrid(table)
    .map((row) => Array.from(row, (slot) => csvCell(slot?.text ?? "")).join(","))
    .join("\n");
}

// CJK, emoji, flags and keycaps count as two columns: close enough to East Asian Width for chat fonts.
// The ranges skip nonspacing marks that would make a narrow base look wide.
// Symbols such as ™, © and ↔ show as text, one column, unless a variation selector makes them emoji.
const WIDE_GRAPHEME =
  /\p{Emoji_Presentation}|\ufe0f|\p{Regional_Indicator}|\u20e3|[\u1100-\u115f\u2e80-\u3029\u302e-\u3098\u309b-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6\u{16fe0}-\u{16fe3}\u{16ff0}-\u{191d2}\u{1aff0}-\u{1b2fb}\u{20000}-\u{2fffd}\u{30000}-\u{3fffd}]/u;
let graphemes: Intl.Segmenter | undefined;

function monospaceWidth(text: string): number {
  graphemes ??= new Intl.Segmenter(undefined, { granularity: "grapheme" });
  let width = 0;
  for (const { segment } of graphemes.segment(text)) width += WIDE_GRAPHEME.test(segment) ? 2 : 1;
  return width;
}

function padToWidth(text: string, width: number, align: string): string {
  const gap = width - monospaceWidth(text);
  if (align === "right") return " ".repeat(gap) + text;
  if (align === "center") {
    const left = Math.floor(gap / 2);
    return " ".repeat(left) + text + " ".repeat(gap - left);
  }
  return text + " ".repeat(gap);
}

/** Each rendered row's cells by column; a spanned slot repeats its cell with empty text. */
function tableGrid(table: Element): Array<Array<{ text: string; cell: Element }>> {
  // Lay cells onto the grid the table renders, so values after a span stay under their headers.
  // As in the HTML table model, a row group bounds every rowspan and an empty row still takes a row.
  // Row groups in document order, with footers last as rendered; consecutive rows directly in
  // the table form one group.
  const groups: Element[][] = [];
  const footers: Element[][] = [];
  let looseRows: Element[] | undefined;
  for (const child of table.children) {
    if (child.tagName === "TR") {
      if (!looseRows) groups.push((looseRows = []));
      looseRows.push(child);
      continue;
    }
    looseRows = undefined;
    if (TABLE_SECTION_TAGS.has(child.tagName)) {
      const rows = [...child.children].filter((row) => row.tagName === "TR");
      (child.tagName === "TFOOT" ? footers : groups).push(rows);
    }
  }
  groups.push(...footers);
  const grid: Array<{ slots: Array<{ text: string; cell: Element }>; hasCells: boolean }> = [];
  for (const groupRows of groups) {
    const start = grid.length;
    for (const _ of groupRows) grid.push({ slots: [], hasCells: false });
    groupRows.forEach((row, offset) => {
      const gridRow = grid[start + offset]!;
      let column = 0;
      for (const cell of row.children) {
        if (cell.tagName !== "TH" && cell.tagName !== "TD") continue;
        gridRow.hasCells = true;
        while (gridRow.slots[column]) column++;
        const text = csvCellText(cell);
        const colSpan = Math.max(1, tableCellSpan(cell, "colSpan", "colspan"));
        const remaining = groupRows.length - offset;
        // rowspan="0" runs to the end of its row group.
        const rowSpan = Math.min(tableCellSpan(cell, "rowSpan", "rowspan") || remaining, remaining);
        for (let down = 0; down < rowSpan; down++) {
          for (let across = 0; across < colSpan; across++) {
            grid[start + offset + down]!.slots[column + across] = {
              text: down === 0 && across === 0 ? text : "",
              cell,
            };
          }
        }
        column += colSpan;
      }
    });
  }
  return grid.filter((gridRow) => gridRow.hasCells).map((gridRow) => gridRow.slots);
}

/**
 * Space-aligned columns for chat apps. The plain text is a code fence, which WhatsApp and
 * Slack show monospaced; rich targets (Teams, Slack) paste the HTML flavor as a code block.
 */
export function serializeTableElementForChat(table: Element): MarkdownClipboardPayload {
  const rows = tableGrid(table);
  if (rows.length === 0) return { text: "", html: "" };
  const columns = Math.max(...rows.map((gridRow) => gridRow.length));
  const texts = rows.map((gridRow) =>
    Array.from({ length: columns }, (_, column) => gridRow[column]?.text ?? ""),
  );
  const widths = Array.from({ length: columns }, (_, column) =>
    Math.max(1, ...texts.map((cells) => monospaceWidth(cells[column] ?? ""))),
  );
  const aligns = widths.map((_, column) => {
    const header = rows[0]?.[column]?.cell as HTMLElement | undefined;
    return header?.style?.textAlign || header?.getAttribute("align") || "";
  });
  const line = (cells: string[]) =>
    widths
      .map((width, column) => padToWidth(cells[column] ?? "", width, aligns[column] ?? ""))
      .join("  ")
      .trimEnd();
  const [header = [], ...body] = texts;
  const lines = [
    line(header),
    widths.map((width) => "-".repeat(width)).join("  "),
    ...body.map(line),
  ];
  const aligned = lines.join("\n");
  const fence = codeFenceFor(aligned);
  return {
    text: `${fence}\n${aligned}\n${fence}`,
    html: `<meta charset="utf-8"><pre>${escapeHtml(aligned)}</pre>`,
  };
}

const TABLE_SECTION_TAGS = new Set(["THEAD", "TBODY", "TFOOT"]);
// Elements that start a new line inside a copied cell.
const HTML_CELL_BLOCK_TAGS = new Set([
  "ARTICLE",
  "BLOCKQUOTE",
  "DETAILS",
  "DIV",
  "H1",
  "H2",
  "H3",
  "H4",
  "H5",
  "H6",
  "LI",
  "OL",
  "P",
  "PRE",
  "SECTION",
  "SUMMARY",
  "TABLE",
  "TR",
  "UL",
]);

// Inline and theme-independent: mail clients and editors drop stylesheets, and a
// copy from the dark theme must still read on a white page. Header cells set their
// own text color so the light band stays readable in a dark paste target.
const HTML_TABLE_STYLE = "border-collapse:collapse";
const HTML_CELL_STYLE = "border:1px solid #d0d7de;padding:6px 12px;vertical-align:top";
const HTML_HEADER_CELL_STYLE = `${HTML_CELL_STYLE};background-color:#f6f8fa;color:#1f2328;font-weight:600`;

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

// Markers in collected cell text: a block edge is a soft line boundary, a break is a <br>.
const CELL_BLOCK_EDGE = "\u0001";
const CELL_LINE_BREAK = "\u0002";
// Protect significant spaces until prose has collapsed, then restore them for spreadsheets.
const INLINE_CODE_SPACE = "\u0003";
const CELL_TEXT_BOUNDARY = new RegExp(`([${CELL_BLOCK_EDGE}${CELL_LINE_BREAK}])`);
// HTML's collapsible whitespace; a nonbreaking space is content.
const COLLAPSIBLE_WHITESPACE = /[ \t\n\r\f]+/g;

/** Protect preformatted lines and spaces from whitespace collapsing. */
function preformattedCellText(text: string, space: string): string {
  return text
    .replace(/\r\n?|\n/g, CELL_LINE_BREAK)
    .replaceAll("\t", space.repeat(4))
    .replaceAll(" ", space);
}

/** Collects a cell's text with block edges and breaks marked, and each formula as its TeX. */
function collectHtmlCellText(node: Node, parts: string[], space?: string): void {
  for (const child of node.childNodes) {
    if (child.nodeType === Node.TEXT_NODE) {
      const text = child.textContent ?? "";
      parts.push(space ? preformattedCellText(text, space) : text);
      continue;
    }
    if (child.nodeType !== Node.ELEMENT_NODE) continue;
    const element = child as Element;
    if (isSkippedElement(element) && !element.hasAttribute("data-markdown-copy")) continue;
    if (element.hasAttribute("data-markdown-math")) {
      parts.push(element.getAttribute("data-markdown-copy")?.trim() ?? "");
      continue;
    }
    if (element.hasAttribute("data-markdown-file-link")) {
      parts.push(preformattedCellText(fileChipPath(element), INLINE_CODE_SPACE));
      continue;
    }
    if (element.tagName === "BR") {
      parts.push(CELL_LINE_BREAK);
      continue;
    }
    if (element.tagName === "PRE") {
      const code: string[] = [];
      collectHtmlCellText(element, code, "\u00a0");
      // A code block's closing newline ends the block, not a blank line.
      const text = code.join("");
      parts.push(
        CELL_BLOCK_EDGE,
        text.endsWith(CELL_LINE_BREAK) ? text.slice(0, -1) : text,
        CELL_BLOCK_EDGE,
      );
      continue;
    }
    // Cells of a nested table stay apart on their row's line.
    const separator = element.tagName === "TD" || element.tagName === "TH" ? " " : "";
    const boundary = HTML_CELL_BLOCK_TAGS.has(element.tagName) ? CELL_BLOCK_EDGE : separator;
    parts.push(boundary);
    collectHtmlCellText(
      element,
      parts,
      space ?? (element.tagName === "CODE" ? INLINE_CODE_SPACE : undefined),
    );
    parts.push(boundary);
  }
}

/**
 * Every explicit break stays a <br>, including repeated and edge ones. Block edges
 * become one break between content, and none where a break already ends the line.
 */
function htmlCellContent(cell: Element): string {
  const parts: string[] = [];
  collectHtmlCellText(cell, parts);
  const tokens = parts.join("").replace(COLLAPSIBLE_WHITESPACE, " ").split(CELL_TEXT_BOUNDARY);
  let html = "";
  let atLineStart = true;
  let pendingBlockEdge = false;
  for (const token of tokens) {
    if (token === CELL_LINE_BREAK) {
      html += "<br>";
      atLineStart = true;
      pendingBlockEdge = false;
    } else if (token === CELL_BLOCK_EDGE) {
      pendingBlockEdge = true;
    } else {
      // Only block edges, explicit breaks and the cell's ends border a text token.
      // Trim here so each break doesn't scan all the preceding lines again.
      const text = token.replace(/^ | $/g, "");
      if (!text) continue;
      if (pendingBlockEdge && !atLineStart) html += "<br>";
      html += escapeHtml(text).replaceAll("\u00a0", "&nbsp;");
      atLineStart = false;
      pendingBlockEdge = false;
    }
  }
  return html.includes(INLINE_CODE_SPACE)
    ? `<span style="white-space:pre-wrap">${html.replaceAll(INLINE_CODE_SPACE, " ")}</span>`
    : html;
}

/** Physical alignment for a paste target; logical values follow the table direction. */
function htmlCellAlignment(align: string, rtl: boolean): string {
  switch (align) {
    case "left":
    case "center":
    case "right":
    case "justify":
      return align;
    case "start":
      return rtl ? "right" : "left";
    case "end":
      return rtl ? "left" : "right";
    default:
      return "";
  }
}

/** HTML's non-negative integer parsing: leading digits count, anything invalid is 1. */
function parseTableSpan(value: string | null): number {
  const span = Number.parseInt(value ?? "", 10);
  return Number.isNaN(span) || span < 0 ? 1 : span;
}

// The DOM normalizes spans; the attribute fallback covers non-DOM callers.
function tableCellSpan(
  cell: Element,
  property: "colSpan" | "rowSpan",
  attribute: "colspan" | "rowspan",
): number {
  const span = (cell as Partial<HTMLTableCellElement>)[property];
  return typeof span === "number" ? span : parseTableSpan(cell.getAttribute(attribute));
}

function htmlSpanAttributes(cell: Element): string {
  const columns = tableCellSpan(cell, "colSpan", "colspan");
  const rows = tableCellSpan(cell, "rowSpan", "rowspan");
  let attributes = columns > 1 ? ` colspan="${columns}"` : "";
  // rowspan="0" runs to the end of its section.
  if (rows !== 1) attributes += ` rowspan="${rows}"`;
  return attributes;
}

function htmlCellStyle(cell: Element, rtl: boolean): string {
  const header = cell.tagName === "TH";
  // An absent inline style reads as "", so fall back to the align attribute on any falsy value.
  const align = (cell as HTMLElement).style?.textAlign || cell.getAttribute("align") || "";
  // Header cells default to the start side like the chat; paste targets would center them.
  const textAlign = htmlCellAlignment(align || (header ? "start" : ""), rtl);
  return `${header ? HTML_HEADER_CELL_STYLE : HTML_CELL_STYLE}${textAlign ? `;text-align:${textAlign}` : ""}`;
}

function htmlTableCell(cell: Element, rtl: boolean): string {
  const tag = cell.tagName === "TH" ? "th" : "td";
  // Bare text, no <p>: Word would drop its 8pt gap but switch to its web font.
  return `<${tag} style="${htmlCellStyle(cell, rtl)}"${htmlSpanAttributes(cell)}>${htmlCellContent(cell)}</${tag}>`;
}

function htmlTableSection(tag: string, rows: ReadonlyArray<Element>, rtl: boolean): string[] {
  let hasCells = false;
  const lines = rows.map((row) => {
    const cells = [...row.children].filter(
      (cell) => cell.tagName === "TH" || cell.tagName === "TD",
    );
    const html = cells.map((cell) => htmlTableCell(cell, rtl)).join("");
    hasCells ||= cells.length > 0;
    return `    <tr>${html}</tr>`;
  });
  return hasCells ? [`  <${tag}>`, ...lines, `  </${tag}>`] : [];
}

/**
 * Inline-styled `<table>` markup without app chrome, so rich paste targets get a table.
 * Sections, header cells, spans, line breaks, direction, and alignment follow the source.
 * Cell content is text: inline formatting and link targets are not copied.
 */
export function serializeTableElementToHtml(table: Element): string {
  const direction = table.getAttribute("dir");
  const rtl =
    direction === "rtl" ||
    (direction !== "ltr" &&
      table.ownerDocument?.defaultView?.getComputedStyle(table).direction === "rtl");
  // A rowspan ends at its row group. Only merge sections when that boundary is immaterial.
  const hasRowSpans = table.querySelector("[rowspan]") !== null;
  const lines: string[] = [];
  let bodyRows: Element[] = [];
  const flushBodyRows = () => {
    lines.push(...htmlTableSection("tbody", bodyRows, rtl));
    bodyRows = [];
  };
  for (const child of table.children) {
    if (child.tagName === "TR") {
      bodyRows.push(child);
      continue;
    }
    if (!TABLE_SECTION_TAGS.has(child.tagName)) continue;
    const rows = [...child.children].filter((row) => row.tagName === "TR");
    if (child.tagName === "TBODY" && !hasRowSpans) {
      bodyRows.push(...rows);
      continue;
    }
    flushBodyRows();
    lines.push(...htmlTableSection(child.tagName.toLowerCase(), rows, rtl));
  }
  flushBodyRows();
  const open = `<table dir="${rtl ? "rtl" : "ltr"}" style="${HTML_TABLE_STYLE}">`;
  return lines.length > 0 ? [open, ...lines, "</table>"].join("\n") : "";
}

/** Where the picture came from, or else what it is called. */
function pictureName(image: Element): string {
  const markdown = image.closest("[data-markdown-copy]")?.getAttribute("data-markdown-copy") ?? "";
  const path = /\]\((.+?)(?: "(?:[^"\\]|\\.)*")?\)$/.exec(markdown)?.[1];
  return path ?? image.getAttribute("alt") ?? "";
}

function sanitizedHtmlFrom(container: Element): string {
  // The section title is part of the answer even though its toggle is a button.
  for (const toggle of container.querySelectorAll("[data-markdown-details-summary]")) {
    const title = document.createElement("strong");
    while (toggle.firstChild) title.appendChild(toggle.firstChild);
    toggle.replaceWith(title);
  }
  for (const wrapper of container.querySelectorAll("[data-markdown-math]")) {
    wrapper.replaceWith(mathSourceElement(wrapper));
  }
  for (const chip of container.querySelectorAll("[data-markdown-file-link]")) {
    const code = chip.ownerDocument.createElement("code");
    code.textContent = fileChipPath(chip);
    chip.replaceWith(code);
  }
  for (const code of container.querySelectorAll<HTMLElement>(":not(pre) > code")) {
    code.style.whiteSpace = "pre-wrap";
  }
  // Only this window can read what it downloaded; anywhere else it pastes as a broken picture.
  for (const image of container.querySelectorAll('img[src^="blob:"]')) {
    const code = image.ownerDocument.createElement("code");
    code.textContent = pictureName(image);
    image.replaceWith(code);
  }
  for (const box of container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')) {
    box.replaceWith(box.checked ? "☑" : "☐");
  }
  // The box a wide table scrolls in would scroll in the pasted text too.
  for (const box of container.querySelectorAll('[role="presentation"][style]')) {
    box.removeAttribute("style");
  }
  for (const table of container.querySelectorAll("table")) {
    const rtl = table.getAttribute("dir") === "rtl";
    table.setAttribute("style", HTML_TABLE_STYLE);
    for (const cell of table.querySelectorAll("th, td")) {
      cell.setAttribute("style", htmlCellStyle(cell, rtl));
    }
  }
  for (const node of container.querySelectorAll(SANITIZED_HTML_SELECTOR)) {
    const markdownCopy = node.getAttribute("data-markdown-copy");
    if (markdownCopy !== null) node.replaceWith(markdownCopy);
    else node.remove();
  }
  return `<meta charset="utf-8">${container.innerHTML}`;
}

// Markdown takes its width from row one. Pad a partial first or last row
// to keep every value under its own column without copying unselected text.
function padRow(row: HTMLTableRowElement, copy: HTMLTableRowElement, side: "start" | "end") {
  if (!copy.cells.length) return;
  const cells = [...row.cells];
  const omitted =
    side === "start" ? cells.slice(0, -copy.cells.length) : cells.slice(copy.cells.length);
  const blanks = omitted.map((cell) => {
    const blank = document.createElement(cell.localName);
    blank.style.textAlign = cell.style.textAlign;
    if (cell.colSpan > 1) blank.setAttribute("colspan", String(cell.colSpan));
    return blank;
  });
  if (side === "start") copy.prepend(...blanks);
  else copy.append(...blanks);
}

/** The range clones each end's ancestors below the common ancestor along the
 * fragment's first or last child chain, even when the drag crosses blocks. */
function restoreSelectionEdge(
  range: Range,
  container: Element,
  side: "start" | "end",
  includeAncestor: boolean,
): void {
  const chain: Node[] = [];
  for (
    let node: Node | null = side === "start" ? range.startContainer : range.endContainer;
    node && node !== range.commonAncestorContainer;
    node = node.parentNode
  ) {
    chain.unshift(node);
  }
  if (includeAncestor) chain.unshift(range.commonAncestorContainer);
  let clone: Node | null = container;
  // Follow the original edges before inserting any missing cells.
  const copies = chain.map(() => {
    clone = (side === "start" ? clone?.firstChild : clone?.lastChild) ?? null;
    return clone;
  });
  // At a boundary between two items the innermost list itself starts
  // the selection. Its enclosing item contributes no marker.
  const firstItem = chain.findLast((node) => node instanceof Element && node.matches("li, ol, ul"));
  for (const [depth, source] of chain.entries()) {
    const copy = copies[depth];
    if (!(copy instanceof Element) || !(source instanceof Element)) continue;
    if (source instanceof HTMLTableRowElement && copy instanceof HTMLTableRowElement) {
      padRow(source, copy, side);
    }
    // Starting at a task's first word leaves its checkbox outside the range.
    if (side !== "start") continue;
    if (source.tagName === "LI") {
      // A drag from a sub-item out of its list clones the parent without
      // its words. Lift the selected children out of that empty item.
      const list = copy.parentElement;
      if (source !== firstItem && list?.matches("ol, ul")) {
        if (list.tagName === "OL") {
          const next = numberedListItems(list)[1];
          if (next) list.setAttribute("start", String(next.number));
        }
        list.before(...copy.childNodes);
        copy.remove();
        if (!list.childElementCount) list.remove();
        continue;
      }
      const box = source.querySelector(TASK_BOX);
      if (box && !copy.querySelector(TASK_BOX)) copy.prepend(box.cloneNode());
    }
    // An ordered list cloned from a later item would renumber from its start.
    if (source.tagName !== "OL") continue;
    const firstCopied = chain[depth + 1] ?? source.childNodes[range.startOffset];
    if (!firstCopied) continue;
    const shown = numberedListItems(source).find(
      ({ item }) =>
        item === firstCopied ||
        firstCopied.compareDocumentPosition(item) & Node.DOCUMENT_POSITION_FOLLOWING,
    );
    const cloned = numberedListItems(copy)[0];
    if (shown && cloned && shown.number !== cloned.number) {
      copy.setAttribute("start", String(shown.number));
    }
  }
}

/** A range clones only the descendants of its common ancestor. Rebuild the missing table
 * around selected sections, rows or cells, leaving a selection inside one cell as text. */
function restoreSelectedTable(container: Element, ancestor: Element) {
  if (!ancestor.matches("table, thead, tbody, tfoot, tr")) return;
  const source = ancestor.closest("table");
  if (!source) return;
  const table = document.createElement("table");
  if (source.dir) table.dir = source.dir;
  if (ancestor.tagName === "TR") {
    const section =
      ancestor.parentElement?.tagName === "THEAD" ? table.createTHead() : table.createTBody();
    section.insertRow().append(...container.childNodes);
  } else {
    table.append(...container.childNodes);
  }

  container.replaceChildren(table);
}

type CodeSections = readonly { text: string; html: string }[];
const highlightedSections = new WeakMap<Element, CodeSections>();

/** Reuse the lexer output without mounting the invisible spans in the chat. */
export function registerCodeForCopy(wrapper: Element, sections: CodeSections) {
  const code = wrapper.querySelector("pre > code");
  if (code) highlightedSections.set(code, sections);
}

function restoreCodeColors(container: Element, range: Range, ancestor: Element) {
  const inside = ancestor.closest("code");
  const originals = inside
    ? [inside]
    : Array.from(ancestor.querySelectorAll("pre.diffs > code")).filter((code) =>
        range.intersectsNode(code),
      );
  if (!originals.length) return;
  const copies = inside
    ? [container]
    : container.querySelectorAll(ancestor.matches("pre") ? "code" : "pre.diffs > code");
  for (const [index, code] of originals.entries()) {
    const sections = highlightedSections.get(code);
    const copy = copies[index];
    if (!sections || !copy) continue;
    // cloneContents leaves out the common ancestor and clips the two end nodes.
    let child = 0;
    for (const [i, section] of Array.from(code.children).entries()) {
      if (!range.intersectsNode(section)) continue;
      const target = section.contains(ancestor) ? copy : copy.children[child++];
      const source = sections[i];
      if (!source || !target || section.childElementCount || section.textContent !== source.text)
        continue;
      const start = range.startContainer === section.firstChild ? range.startOffset : 0;
      const selected = target.textContent ?? "";
      if (!selected || selected !== source.text.slice(start, start + selected.length)) continue;
      target.innerHTML = source.html;
      if (selected === source.text) continue;
      // Keep the token styles even when the selection cuts a token in two.
      const walker = document.createTreeWalker(target, NodeFilter.SHOW_TEXT);
      let offset = 0;
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const text = node.nodeValue ?? "";
        node.nodeValue = text.slice(
          Math.max(0, start - offset),
          Math.max(0, start + selected.length - offset),
        );
        offset += text.length;
      }
    }
  }
}

// Loose lists put a formatting newline on either side of the item's paragraph.
function onlyFormatting(node: Node | null, edge: "previousSibling" | "nextSibling") {
  for (; node; node = node[edge]) {
    if (!(node instanceof Text) || node.data.trim()) return false;
  }
  return true;
}

// Chrome often ends a triple-click just inside the next block. Keep the
// preceding item's wrapper (and number), but don't clone an empty sibling.
function excludeUnselectedBlocks(range: Range) {
  const common = range.commonAncestorContainer;
  if (range.startContainer instanceof Text && range.startOffset === range.startContainer.length) {
    for (
      let node: Node | null = range.startContainer;
      node && node !== common;
      node = node.parentNode
    ) {
      if (startsLine(node) || node instanceof HTMLLIElement) range.setStartAfter(node);
      if (!onlyFormatting(node.nextSibling, "nextSibling")) break;
    }
  }
  if (range.endOffset !== 0) return;
  // A file's icon precedes its first letter. Walk from the whole chip so
  // neither the icon nor its copy wrapper can keep an unselected item alive.
  const end = range.endContainer;
  const file = (end instanceof Element ? end : end.parentElement)?.closest(
    "[data-markdown-file-link]",
  );
  const excluded = file?.closest("[data-markdown-copy]") ?? file;
  if (excluded) {
    range.setEndBefore(excluded);
    if (range.collapsed) return;
  }
  for (let node: Node | null = excluded ?? end; node && node !== common; node = node.parentNode) {
    if (startsLine(node) || node instanceof HTMLLIElement) range.setEndBefore(node);
    if (!onlyFormatting(node.previousSibling, "previousSibling")) break;
  }
}

/**
 * What a selection copies as. An element with `data-markdown-copy` copies as that text, so an empty
 * one marks what stands around a message (its time, its buttons) and is never part of a copy.
 */
export function chatMarkdownClipboardPayload(
  selection: Selection,
): MarkdownClipboardPayload | null {
  const texts: string[] = [];
  const htmls: string[] = [];
  for (let index = 0; index < selection.rangeCount; index += 1) {
    const range = selection.getRangeAt(index);
    if (range.collapsed) continue;
    const expanded = range.cloneRange();
    trimUnselectedMath(expanded);
    excludeUnselectedBlocks(expanded);
    if (expanded.collapsed) continue;
    const elementOf = (node: Node) =>
      node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
    // The text of a formula or file label can differ from its source.
    // cloneContents must include the wrapper even for a label-only selection.
    const atomic = "[data-markdown-math], [data-markdown-file-link]";
    const first = elementOf(expanded.startContainer)?.closest(atomic);
    const last = elementOf(expanded.endContainer)?.closest(atomic);
    if (first) {
      if (
        first.hasAttribute("data-markdown-file-link") &&
        expanded.startContainer instanceof Text &&
        expanded.startOffset === expanded.startContainer.length
      )
        expanded.setStartAfter(first);
      else expanded.setStartBefore(first);
    }
    if (last) expanded.setEndAfter(last);
    if (expanded.collapsed) continue;
    const container = document.createElement("div");
    const contents = expanded.cloneContents();
    // A selection across items or quoted paragraphs omits their common wrapper.
    const common = expanded.commonAncestorContainer;
    // A triple-click on the parent of a sublist ends inside its first
    // child. The range leaves both the selected item and its list out.
    const parentList =
      common instanceof HTMLLIElement &&
      expanded.endContainer === common &&
      range.endContainer !== common
        ? common.parentElement
        : null;
    const wrapped =
      !!parentList || (common instanceof Element && common.matches("ol, ul, blockquote"));
    if (wrapped) {
      const block = common.cloneNode();
      block.appendChild(contents);
      container.append(block);
    } else {
      container.append(contents);
    }
    restoreSelectionEdge(expanded, container, "start", wrapped);
    restoreSelectionEdge(expanded, container, "end", wrapped);
    if (parentList?.matches("ol, ul")) {
      const list = parentList.cloneNode() as Element;
      if (parentList.tagName === "OL") {
        const shown = numberedListItems(parentList).find(({ item }) => item === common);
        if (shown) list.setAttribute("start", String(shown.number));
      }
      list.append(...container.childNodes);
      container.append(list);
    }
    // Across messages, copy the rows without the list around them, which places each one by hand.
    const rows = [...container.querySelectorAll("[data-timeline-row-id]")];
    if (rows.length > 0) container.replaceChildren(...rows);
    const ancestor = range.commonAncestorContainer;
    const ancestorElement =
      ancestor.nodeType === Node.ELEMENT_NODE ? (ancestor as Element) : ancestor.parentElement;
    if (ancestorElement && rows.length === 0) restoreSelectedTable(container, ancestorElement);
    if (ancestorElement) restoreCodeColors(container, expanded, ancestorElement);
    if (!first && !last && ancestorElement?.closest("pre")) {
      const text = range.toString();
      if (text) {
        // The range excludes the pre. Nest the text so HTML keeps even a leading newline.
        const pre = document.createElement("pre");
        const code = pre.appendChild(document.createElement("code"));
        while (container.firstChild) code.appendChild(container.firstChild);
        container.append(pre);
        texts.push(text);
        htmls.push(sanitizedHtmlFrom(container));
      }
      continue;
    }
    const text = (rows.length > 0 ? rows : [container])
      .map(serializeRenderedMarkdownFragment)
      .filter(Boolean)
      .join("\n\n");
    if (!text) continue;
    texts.push(text);
    htmls.push(sanitizedHtmlFrom(container));
  }
  if (texts.length === 0) return null;
  return { text: texts.join("\n\n"), html: htmls.join("") };
}
