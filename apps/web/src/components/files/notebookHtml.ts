export interface NotebookTableCell {
  readonly text: string;
  readonly heading: boolean;
  readonly colSpan: number;
  readonly rowSpan: number;
}

export interface NotebookHtml {
  readonly tables: ReadonlyArray<ReadonlyArray<ReadonlyArray<NotebookTableCell>>>;
  /** The words outside the tables, such as "120 rows × 4 columns". */
  readonly text: string;
}

const MAX_ROWS = 500;
const MAX_COLUMNS = 60;

/**
 * The words and tables of an HTML output. The markup itself is never put on the page: a parsed
 * document of its own runs no script and loads nothing.
 */
export function readNotebookHtml(html: string): NotebookHtml {
  const document = new DOMParser().parseFromString(html, "text/html");
  for (const hidden of document.querySelectorAll("script, style, template, noscript"))
    hidden.remove();
  // Words alone lose the lines their markup made.
  for (const lineBreak of document.querySelectorAll("br")) lineBreak.replaceWith("\n");
  const tables = [...document.querySelectorAll("table")].filter(
    (table) => !table.parentElement?.closest("table"),
  );
  const read = tables.map((table) =>
    [...table.rows].slice(0, MAX_ROWS).map((row) =>
      [...row.cells].slice(0, MAX_COLUMNS).map((cell) => ({
        text: cell.textContent.trim(),
        heading: cell.tagName === "TH",
        colSpan: Math.min(Math.max(cell.colSpan, 1), MAX_COLUMNS),
        rowSpan: Math.min(Math.max(cell.rowSpan, 1), MAX_ROWS),
      })),
    ),
  );
  for (const table of tables) table.replaceWith("\n");
  for (const block of document.querySelectorAll("p, div, li, pre, h1, h2, h3, h4, h5, h6"))
    block.after("\n");
  const text = (document.body.textContent ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .join("\n");
  return { tables: read.filter((rows) => rows.length > 0), text };
}
