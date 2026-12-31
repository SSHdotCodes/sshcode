import {
  parseDiffFromFile,
  type FileDiffContentsLoader,
  type FileDiffMetadata,
} from "@pierre/diffs";
import { buildFileDiffContentVersion, getRenderablePatch } from "./diffRendering";
import { isNotebookFile } from "@t3tools/shared/notebookPreview";

export const canCompareCells = (file: FileDiffMetadata) =>
  isNotebookFile(file.name) && file.hunks.length > 0 && file.type !== "rename-pure";

// Read only source. A preview can show a partial notebook or skip empty cells,
// either of which would hide edits in a comparison.
function cellText(text: string) {
  let notebook: unknown;
  try {
    notebook = JSON.parse(text);
  } catch {
    return null;
  }
  if (
    !notebook ||
    typeof notebook !== "object" ||
    !("cells" in notebook) ||
    !Array.isArray(notebook.cells)
  )
    return null;
  const lines: string[] = [];
  for (const cell of notebook.cells) {
    const type: unknown = cell?.cell_type;
    const source: unknown = cell?.source;
    if (type !== "code" && type !== "markdown" && type !== "raw") return null;
    if (
      typeof source !== "string" &&
      !(Array.isArray(source) && source.every((line) => typeof line === "string"))
    )
      return null;
    const content = typeof source === "string" ? source : source.join("");
    const label = type === "code" ? "Code" : type === "markdown" ? "Markdown" : "Raw";
    lines.push(`── ${label} ──\n${content.replace(/\r\n?/g, "\n")}`);
  }
  return lines.length ? lines.join("\n\n") + "\n" : "";
}

// A compare costs lines times edits. Past this many, a rewritten notebook would freeze the
// window for seconds, so it keeps its Git patch.
const LIMITED = { context: 5, maxEditLength: 3_000 };

/** A partial patch can outlive the checkout that produced it. Don't show a
 * different edit if someone saved the notebook while we loaded its two sides.
 * The patch may leave out changes of whitespace, so spaces don't count. */
function matchesPatch(file: FileDiffMetadata, oldText: string, newText: string) {
  const before = oldText.split("\n");
  const after = newText.split("\n");
  const matches = (raw: string[], lines: string[], index: number, start: number, count: number) => {
    for (let i = 0; i < count; i++) {
      if (raw[index + i]?.replace(/\s+/g, "") !== lines[start - 1 + i]?.replace(/\s+/g, ""))
        return false;
    }
    return true;
  };
  // Between its hunks a patch says nothing changed. An edit there was saved after it was made.
  let oldLine = 0;
  let newLine = 0;
  const unchanged = (oldEnd: number, newEnd: number) => {
    const words = (lines: string[], from: number, to: number) =>
      lines.slice(from, to).join("").replace(/\s+/g, "");
    return words(before, oldLine, oldEnd) === words(after, newLine, newEnd);
  };
  for (const h of file.hunks) {
    // Without lines on one side, Git names the line before the change.
    const oldStart = h.deletionCount === 0 ? h.deletionStart : h.deletionStart - 1;
    const newStart = h.additionCount === 0 ? h.additionStart : h.additionStart - 1;
    if (
      !matches(file.deletionLines, before, h.deletionLineIndex, h.deletionStart, h.deletionCount) ||
      !matches(file.additionLines, after, h.additionLineIndex, h.additionStart, h.additionCount) ||
      !unchanged(oldStart, newStart)
    )
      return false;
    oldLine = oldStart + h.deletionCount;
    newLine = newStart + h.additionCount;
  }
  return unchanged(before.length, after.length);
}

export async function notebookDiff(file: FileDiffMetadata, load?: FileDiffContentsLoader) {
  try {
    if (!canCompareCells(file)) return null;
    const partial = file.isPartial && file.type !== "new" && file.type !== "deleted";
    const fromStart = !partial || (file.hunks.length === 1 && !file.hunks[0]!.collapsedBefore);
    let before =
      file.type === "new" ? "" : fromStart ? cellText(file.deletionLines.join("")) : null;
    let after =
      file.type === "deleted" ? "" : fromStart ? cellText(file.additionLines.join("")) : null;
    if (partial && load && (before === null || after === null)) {
      const { oldFile, newFile } = await load(file);
      if (!oldFile || !matchesPatch(file, oldFile.contents, newFile.contents)) return null;
      before = cellText(oldFile.contents);
      after = cellText(newFile.contents);
    }
    if (before === null || after === null) return null;
    const diff = parseDiffFromFile(
      file.type === "new"
        ? null
        : { name: file.prevName ?? file.name, contents: before, lang: "text" },
      file.type === "deleted" ? null : { name: file.name, contents: after, lang: "text" },
      // One empty side has nothing to compare, however long the other is.
      before && after ? LIMITED : { context: 5 },
    );
    return {
      ...file,
      ...diff,
      type: file.type,
      name: file.name,
      cacheKey: `${file.cacheKey ?? buildFileDiffContentVersion(file)}:notebook-cells`,
    };
  } catch {
    // A malformed file or a revision that went away still has its original Git patch.
    return null;
  }
}

// Never use the working tree for a past turn. Older servers can return an
// ordinary patch here, so require the right file and context from line one.
export function turnNotebookLoader(
  read: (path: string) => Promise<string>,
): FileDiffContentsLoader {
  return async ({ name }) => {
    const parsed = getRenderablePatch(await read(name));
    const file = parsed?.kind === "files" && parsed.files.find((f) => f.name === name);
    if (!file || file.hunks.length !== 1 || file.hunks[0]!.collapsedBefore)
      throw new Error("Notebook unavailable.");
    return {
      oldFile: { name: file.prevName ?? name, contents: file.deletionLines.join("") },
      newFile: { name, contents: file.additionLines.join("") },
    };
  };
}
