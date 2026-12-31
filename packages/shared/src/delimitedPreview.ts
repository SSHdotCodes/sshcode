// Some pickers label CSVs as Excel workbooks. Only accept aliases on a .csv file.
export function matchesCsvMimeType(name: string, mime: string | undefined) {
  return (
    mime === "text/csv" ||
    ((mime === "application/csv" || mime === "application/vnd.ms-excel") && /\.csv$/i.test(name))
  );
}

/** A table preview is bounded independently of the source preview's byte limit. */
export function filePreviewDelimiter(file: { name: string; mimeType?: string }): "," | "\t" | null {
  const mime = file.mimeType?.split(";", 1)[0]?.trim().toLowerCase();
  if (matchesCsvMimeType(file.name, mime)) return ",";
  if (mime === "text/tab-separated-values") return "\t";
  if (mime && mime !== "text/plain" && mime !== "application/octet-stream") return null;
  if (/\.csv$/i.test(file.name)) return ",";
  if (/\.tsv$/i.test(file.name)) return "\t";
  return null;
}

/**
 * What parts the cells of a file named .csv. Where a comma is the decimal sign, as in Germany,
 * Excel writes semicolons, and may say so in a first line like "sep=;".
 */
function usedDelimiter(text: string, from: number, named: "," | "\t") {
  if (named !== ",") return { delimiter: named, start: from };
  const hint = /^sep=([,;|\t])(?:\r\n?|\n|$)/i.exec(text.slice(from, from + 8));
  if (hint) return { delimiter: hint[1]!, start: from + hint[0].length };
  // The first line names the columns. What it has most of parts them.
  const found: Record<string, number> = { ",": 0, ";": 0, "\t": 0 };
  let quoted = false;
  for (let index = from; index < text.length; index++) {
    const char = text[index]!;
    if (char === '"') quoted = !quoted;
    else if (quoted) continue;
    else if (char === "\n" || char === "\r") break;
    else if (char in found) found[char]! += 1;
  }
  const most = Math.max(...Object.values(found));
  const delimiter = found[named] === most ? named : found[";"] === most ? ";" : "\t";
  return { delimiter, start: from };
}

/** Preserve quoted delimiters, escaped quotes and multiline cells; raw mode retains all text. */
export function parseDelimitedPreview(text: string, named: "," | "\t", maxRows = 100) {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  let truncated = false;
  const used = usedDelimiter(text, text.charCodeAt(0) === 0xfeff ? 1 : 0, named);
  const { delimiter } = used;
  let rowStart = used.start;
  const endCell = () => {
    if (row.length < 30) row.push(cell);
    else truncated = true;
    cell = "";
  };
  for (let index = rowStart; index < text.length; index++) {
    const char = text[index];
    if (char === '"') {
      if (quoted && text[index + 1] === '"') {
        if (cell.length < 2000) cell += '"';
        else truncated = true;
        index++;
        continue;
      }
      if (quoted || cell === "") {
        quoted = !quoted;
        continue;
      }
    }
    if (!quoted && (char === delimiter || char === "\n" || char === "\r")) {
      endCell();
      if (char !== delimiter) {
        rows.push(row);
        row = [];
        if (char === "\r" && text[index + 1] === "\n") index++;
        rowStart = index + 1;
        if (rows.length === maxRows)
          return { rows, truncated: truncated || index < text.length - 1 };
      }
    } else if (cell.length < 2000) cell += char;
    else truncated = true;
  }
  if (rowStart < text.length) {
    endCell();
    rows.push(row);
  }
  return { rows, truncated: truncated || quoted };
}
