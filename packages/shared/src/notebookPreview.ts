/** One thing a cell printed or drew. Everything in it comes from the file and is only ever shown. */
export type NotebookOutput =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "error"; readonly text: string }
  | { readonly kind: "markdown"; readonly text: string }
  | { readonly kind: "image"; readonly src: string }
  | { readonly kind: "html"; readonly html: string; readonly text: string }
  /** Something only Jupyter can draw, such as a widget. */
  | { readonly kind: "interactive" };

export interface NotebookCell {
  readonly kind: "markdown" | "code" | "raw";
  readonly source: string;
  /** What the source is written in. Only code has one. */
  readonly language: string;
  /** The number Jupyter shows beside a cell that ran. */
  readonly count: number | null;
  readonly outputs: ReadonlyArray<NotebookOutput>;
}

export interface NotebookPreview {
  readonly cells: ReadonlyArray<NotebookCell>;
  /** False for a file cut by the preview's size limit: whole cells up to the cut are here. */
  readonly complete: boolean;
}

export const isNotebookFile = (name: string): boolean => /\.ipynb$/i.test(name);

type Json = Readonly<Record<string, unknown>>;

const object = (value: unknown): Json | null =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Json) : null;

/** Notebooks save a text as one string or as its lines. */
const joined = (value: unknown): string =>
  typeof value === "string"
    ? value
    : Array.isArray(value)
      ? value.filter((part) => typeof part === "string").join("")
      : "";

const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);
const TERMINAL_CODES = new RegExp(
  `${ESC}(?:\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)?|\\[[0-?]*[ -/]*[@-~]|[@-Z\\\\^_])`,
  "g",
);

/** What a terminal would be showing at the end: no color codes, and a progress bar's last state. */
export function settledTerminalText(text: string): string {
  const plain = text.replace(TERMINAL_CODES, "").replace(/\r+\n/g, "\n");
  if (!plain.includes("\r")) return plain;
  return plain
    .split("\n")
    .map((line) => line.split("\r").findLast((state) => state.trim() !== "") ?? "")
    .join("\n");
}

const PICTURES = ["image/png", "image/jpeg", "image/webp", "image/gif"] as const;

/** The richest form that can be shown without running anything from the file. */
function shownForm(data: Json): NotebookOutput | null {
  for (const mimeType of PICTURES) {
    const base64 = joined(data[mimeType]).replace(/\s+/g, "");
    if (/^[A-Za-z0-9+/]+={0,2}$/.test(base64))
      return { kind: "image", src: `data:${mimeType};base64,${base64}` };
  }
  // As a picture, an SVG can neither run scripts nor load anything.
  const svg = joined(data["image/svg+xml"]);
  if (svg.trim())
    return { kind: "image", src: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}` };
  const plain = joined(data["text/plain"]);
  // "<IPython.core.display.HTML object>" names the thing and says nothing about it.
  const text = /^<[\w.]+(?: object)?(?: at 0x[\da-f]+)?>$/i.test(plain.trim()) ? "" : plain;
  const html = joined(data["text/html"]);
  if (html.trim()) return { kind: "html", html, text };
  const markdown = joined(data["text/markdown"]) || joined(data["text/latex"]);
  if (markdown.trim()) return { kind: "markdown", text: markdown };
  if (text.trim()) return { kind: "text", text: settledTerminalText(text) };
  if (data["application/json"] !== undefined)
    return { kind: "text", text: JSON.stringify(data["application/json"], null, 2) };
  return Object.keys(data).some((mimeType) => mimeType.startsWith("application/"))
    ? { kind: "interactive" }
    : plain.trim()
      ? { kind: "text", text: plain }
      : null;
}

function readOutputs(value: unknown): NotebookOutput[] {
  if (!Array.isArray(value)) return [];
  const outputs: NotebookOutput[] = [];
  // A long print is saved in many pieces, and a progress bar's piece starts in the last one's line.
  let printed = "";
  const endPrinted = () => {
    const text = settledTerminalText(printed);
    if (text.trim()) outputs.push({ kind: "text", text });
    printed = "";
  };
  for (const entry of value) {
    const output = object(entry);
    if (!output) continue;
    if (output["output_type"] === "stream") {
      printed += joined(output["text"]);
      continue;
    }
    endPrinted();
    if (output["output_type"] === "error") {
      const traceback = Array.isArray(output["traceback"])
        ? output["traceback"].filter((line) => typeof line === "string").join("\n")
        : "";
      const name = [joined(output["ename"]), joined(output["evalue"])].filter(Boolean).join(": ");
      // IPython opens with a rule as wide as a terminal.
      const text = settledTerminalText(traceback || name).replace(/^\s*-{20,}[^\S\n]*\n/, "");
      outputs.push({ kind: "error", text: text || "Failed" });
      continue;
    }
    const shown = shownForm(object(output["data"]) ?? {});
    if (shown) outputs.push(shown);
  }
  endPrinted();
  return outputs;
}

const CELL_MAGIC_LANGUAGES = new Map([
  ["bash", "bash"],
  ["sh", "bash"],
  ["script", "bash"],
  ["html", "html"],
  ["javascript", "javascript"],
  ["js", "javascript"],
  ["latex", "latex"],
  ["markdown", "markdown"],
  ["sql", "sql"],
  ["bigquery", "sql"],
]);

function readCell(value: unknown, language: string): NotebookCell | null {
  const cell = object(value);
  if (!cell) return null;
  const source = joined(cell["source"]);
  const type = cell["cell_type"];
  if (type !== "code")
    return source.trim()
      ? {
          kind: type === "markdown" ? "markdown" : "raw",
          source,
          language: "",
          count: null,
          outputs: [],
        }
      : null;
  const outputs = readOutputs(cell["outputs"]);
  if (!source.trim() && outputs.length === 0) return null;
  const magic = /^\s*%%(\w+)/.exec(source)?.[1];
  const count = cell["execution_count"];
  return {
    kind: "code",
    source,
    language: (magic && CELL_MAGIC_LANGUAGES.get(magic)) || language,
    count: typeof count === "number" ? count : null,
    outputs,
  };
}

/** The whole cells of a notebook whose end is missing. */
function cellsBeforeCut(text: string): unknown[] | null {
  const cells: unknown[] = [];
  let depth = 0;
  let stringStart = -1;
  let lastString = "";
  let inCells = false;
  let cellStart = -1;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (stringStart >= 0) {
      if (char === "\\") index += 1;
      else if (char === '"') {
        if (depth === 1) lastString = text.slice(stringStart, index);
        stringStart = -1;
      }
      continue;
    }
    if (char === '"') stringStart = index + 1;
    else if (char === "{" || char === "[") {
      depth += 1;
      if (depth === 2 && char === "[") inCells = lastString === "cells";
      else if (depth === 3 && inCells && char === "{") cellStart = index;
    } else if (char === "}" || char === "]") {
      if (depth === 3 && inCells && cellStart >= 0) {
        try {
          cells.push(JSON.parse(text.slice(cellStart, index + 1)));
        } catch {
          return null;
        }
        cellStart = -1;
      }
      if (depth === 2 && inCells) return cells;
      depth -= 1;
    }
  }
  return inCells ? cells : null;
}

/** Null when the text is not a notebook this can show; its source still can be. */
export function parseNotebook(text: string): NotebookPreview | null {
  let file: Json | null = null;
  let complete = true;
  try {
    file = object(JSON.parse(text));
  } catch {
    const cells = cellsBeforeCut(text);
    if (cells === null) return null;
    file = { cells };
    complete = false;
  }
  if (!file || !Array.isArray(file["cells"])) return null;
  const metadata = object(file["metadata"]);
  const language =
    joined(object(metadata?.["language_info"])?.["name"]) ||
    joined(object(metadata?.["kernelspec"])?.["language"]) ||
    "python";
  return {
    cells: file["cells"].flatMap((cell) => readCell(cell, language.toLowerCase()) ?? []),
    complete,
  };
}
