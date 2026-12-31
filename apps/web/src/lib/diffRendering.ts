import { parsePatchFiles, processFile } from "@pierre/diffs/utils/parsePatchFiles";
import { parseDiffFromFile } from "@pierre/diffs";
import type { FileDiffMetadata } from "@pierre/diffs/types";
import { setCustomExtension } from "@pierre/diffs/utils/getFiletypeFromFileName";
import { CODE_FILE_LANGUAGES } from "@t3tools/shared/codeFileNames";

import { registerLightCodeTheme } from "./lightCodeTheme";

for (const [name, language] of Object.entries(CODE_FILE_LANGUAGES)) {
  setCustomExtension(name, language);
}

const DIFF_THEME_NAMES = {
  light: registerLightCodeTheme(),
  dark: "pierre-dark",
} as const;

export type DiffThemeName = (typeof DIFF_THEME_NAMES)[keyof typeof DIFF_THEME_NAMES];

export function resolveDiffThemeName(theme: "light" | "dark"): DiffThemeName {
  return theme === "dark" ? DIFF_THEME_NAMES.dark : DIFF_THEME_NAMES.light;
}

const FNV_OFFSET_BASIS_32 = 0x811c9dc5;
const FNV_PRIME_32 = 0x01000193;
const SECONDARY_HASH_SEED = 0x9e3779b9;
const SECONDARY_HASH_MULTIPLIER = 0x85ebca6b;

export function fnv1a32(
  input: string,
  seed = FNV_OFFSET_BASIS_32,
  multiplier = FNV_PRIME_32,
): number {
  let hash = seed >>> 0;
  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index);
    hash = Math.imul(hash, multiplier) >>> 0;
  }
  return hash >>> 0;
}

export function buildPatchCacheKey(patch: string, scope = "diff-panel"): string {
  const normalizedPatch = patch.trim();
  const primary = fnv1a32(normalizedPatch, FNV_OFFSET_BASIS_32, FNV_PRIME_32).toString(36);
  const secondary = fnv1a32(
    normalizedPatch,
    SECONDARY_HASH_SEED,
    SECONDARY_HASH_MULTIPLIER,
  ).toString(36);
  return `${scope}:${normalizedPatch.length}:${primary}:${secondary}`;
}

export type RenderablePatch =
  | {
      kind: "files";
      files: FileDiffMetadata[];
      sourceFiles: FileDiffMetadata[];
    }
  | {
      kind: "raw";
      text: string;
      reason: string;
    };

export interface DiffLineStat {
  additions: number;
  deletions: number;
}

export function getDiffLineStat(files: ReadonlyArray<FileDiffMetadata>): DiffLineStat {
  return files.reduce<DiffLineStat>(
    (total, file) => {
      for (const hunk of file.hunks) {
        total.additions += hunk.additionLines;
        total.deletions += hunk.deletionLines;
      }

      return total;
    },
    { additions: 0, deletions: 0 },
  );
}

/** The parser drops the line in which Git says that a file is binary. */
type ParsedFileDiff = FileDiffMetadata & { isBinary?: boolean };

const BINARY_FILE_PATTERN =
  /^index ([0-9a-f]+)\.\.([0-9a-f]+)[^\n]*\n(?:Binary files |GIT binary patch)/gm;

/** Notes on each file whether the patch calls it binary. A file's contents are named by its ids. */
function markBinaryFiles(files: ReadonlyArray<ParsedFileDiff>, patch: string) {
  const candidates = files.filter((file) => file.hunks.length === 0 && file.newObjectId);
  if (candidates.length === 0) return;
  const binary = new Set<string>();
  for (const [, prevId, newId] of patch.matchAll(BINARY_FILE_PATTERN))
    binary.add(`${prevId}..${newId}`);
  for (const file of candidates)
    if (binary.has(`${file.prevObjectId}..${file.newObjectId}`)) file.isBinary = true;
}

// With git diff -w, a context line can end the new file before a deleted tail.
// Pierre applies its missing-newline marker to both sides, joining two old lines.
function restoreDeletedLineBreak(file: FileDiffMetadata) {
  const hunk = file.hunks.at(-1);
  if (!hunk?.noEOFCRAdditions || !hunk.noEOFCRDeletions) return;
  const tail = hunk.hunkContent.at(-1);
  if (tail?.type !== "change" || tail.additions !== 0) return;
  const index = tail.deletionLineIndex - 1;
  const line = file.deletionLines[index];
  if (line === undefined || line.endsWith("\n")) return;

  file.deletionLines[index] = line + "\n";
  file.deletionCharacterCount++;
  hunk.noEOFCRDeletions = !file.deletionLines.at(-1)?.endsWith("\n");
}

interface RenderablePatchOptions {
  ignoreWhitespace?: boolean;
  /**
   * Pierre's partial-patch parser keeps hunk render starts in source-file
   * coordinates. Its virtualizer iterates partial patches as compact rows, so
   * review diffs need compact render starts while retaining collapsedBefore
   * for the "N unmodified lines" separator.
   */
  compactPartialHunkOffsets?: boolean;
}

// A diff costs lines times edits, so a rewritten file would freeze the app. A line that only one
// side has never matches: leaving those lines out and putting them back gives the same rows.
function diffStrippedText(oldText: string, newText: string, contextLines: number) {
  const oldLines = oldText.split("\n").slice(0, -1);
  const newLines = newText.split("\n").slice(0, -1);
  const inOld = new Set(oldLines);
  const inNew = new Set(newLines);
  const oldShared = [...oldLines.keys()].filter((index) => inNew.has(oldLines[index]!));
  const newShared = [...newLines.keys()].filter((index) => inOld.has(newLines[index]!));
  // When only the original context matches, rebuilding the hunk cannot hide a change.
  if (oldShared.length === contextLines && newShared.length === contextLines) return null;
  const shared = parseDiffFromFile(
    { name: "a", contents: oldShared.map((index) => `${oldLines[index]}\n`).join("") },
    { name: "b", contents: newShared.map((index) => `${newLines[index]}\n`).join("") },
    { context: Infinity },
  ).hunks[0]?.hunkContent ?? [
    { type: "context", lines: oldShared.length, additionLineIndex: 0, deletionLineIndex: 0 },
  ];
  let patch = `--- a\n+++ b\n@@ -1,${oldLines.length} +1,${newLines.length} @@\n`;
  let oldIndex = 0;
  let newIndex = 0;
  const addChanges = (oldEnd = oldLines.length, newEnd = newLines.length) => {
    while (oldIndex < oldEnd) patch += `-${oldLines[oldIndex++]}\n`;
    while (newIndex < newEnd) patch += `+${newLines[newIndex++]}\n`;
  };
  for (const block of shared) {
    if (block.type === "change") continue;
    for (let line = 0; line < block.lines; line += 1) {
      addChanges(
        oldShared[block.deletionLineIndex + line],
        newShared[block.additionLineIndex + line],
      );
      patch += ` ${oldLines[oldIndex++]}\n`;
      newIndex += 1;
    }
  }
  addChanges();
  return processFile(patch)?.hunks[0];
}

function hideWhitespaceChanges(file: FileDiffMetadata): FileDiffMetadata {
  let splitDelta = 0;
  let unifiedDelta = 0;
  const hunks = file.hunks.map((hunk) => {
    const positioned = {
      ...hunk,
      splitLineStart: hunk.splitLineStart + splitDelta,
      unifiedLineStart: hunk.unifiedLineStart + unifiedDelta,
    };
    // Re-diffing a pure insertion or deletion can move it past identical context.
    if (!hunk.additionLines || !hunk.deletionLines) return positioned;
    const oldContents = file.deletionLines
      .slice(hunk.deletionLineIndex, hunk.deletionLineIndex + hunk.deletionCount)
      .map((line) => `${line.replace(/\s/g, "")}\n`)
      .join("");
    const newContents = file.additionLines
      .slice(hunk.additionLineIndex, hunk.additionLineIndex + hunk.additionCount)
      .map((line) => `${line.replace(/\s/g, "")}\n`)
      .join("");
    const filtered =
      oldContents === newContents
        ? undefined
        : diffStrippedText(oldContents, newContents, hunk.deletionCount - hunk.deletionLines);
    if (filtered === null) return positioned;
    const next = {
      ...positioned,
      additionLines: filtered?.additionLines ?? 0,
      deletionLines: filtered?.deletionLines ?? 0,
      hunkContent: filtered
        ? filtered.hunkContent.map((content) => ({
            ...content,
            additionLineIndex: content.additionLineIndex + hunk.additionLineIndex,
            deletionLineIndex: content.deletionLineIndex + hunk.deletionLineIndex,
          }))
        : [
            {
              type: "context" as const,
              lines: hunk.additionCount,
              additionLineIndex: hunk.additionLineIndex,
              deletionLineIndex: hunk.deletionLineIndex,
            },
          ],
      splitLineCount: filtered?.splitLineCount ?? hunk.additionCount,
      unifiedLineCount: filtered?.unifiedLineCount ?? hunk.additionCount,
    };
    splitDelta += next.splitLineCount - hunk.splitLineCount;
    unifiedDelta += next.unifiedLineCount - hunk.unifiedLineCount;
    return next;
  });
  return {
    ...file,
    hunks,
    splitLineCount: file.splitLineCount + splitDelta,
    unifiedLineCount: file.unifiedLineCount + unifiedDelta,
    ...(file.cacheKey ? { cacheKey: `${file.cacheKey}:ignore-whitespace` } : {}),
  };
}

function compactPartialHunkOffsets(file: FileDiffMetadata): FileDiffMetadata {
  if (!file.isPartial) return file;

  let splitLineStart = 0;
  let unifiedLineStart = 0;
  const hunks = file.hunks.map((hunk) => {
    const compactHunk = {
      ...hunk,
      splitLineStart,
      unifiedLineStart,
    };
    splitLineStart += hunk.splitLineCount;
    unifiedLineStart += hunk.unifiedLineCount;
    return compactHunk;
  });

  return {
    ...file,
    hunks,
    splitLineCount: splitLineStart,
    unifiedLineCount: unifiedLineStart,
    ...(file.cacheKey ? { cacheKey: `${file.cacheKey}:compact-partial` } : {}),
  };
}

export function getRenderablePatch(
  patch: string | undefined,
  cacheScope = "diff-panel",
  options: RenderablePatchOptions = {},
): RenderablePatch | null {
  // Only line breaks: the last line shown can be blank or end in spaces.
  const normalizedPatch = patch?.replace(/^\s*\n|\n+$/g, "");
  if (!normalizedPatch?.trim()) return null;

  try {
    // Only a Git marker means a missing newline, even on the last line in the patch.
    const parsedPatches = parsePatchFiles(
      normalizedPatch + "\n",
      buildPatchCacheKey(normalizedPatch, cacheScope),
    );
    const sourceFiles = parsedPatches.flatMap((parsedPatch) => parsedPatch.files);
    markBinaryFiles(sourceFiles, normalizedPatch);
    const files = sourceFiles.map((file) => {
      restoreDeletedLineBreak(file);
      const filtered = options.ignoreWhitespace ? hideWhitespaceChanges(file) : file;
      return options.compactPartialHunkOffsets ? compactPartialHunkOffsets(filtered) : filtered;
    });
    if (files.length > 0) {
      return { kind: "files", files, sourceFiles };
    }

    return {
      kind: "raw",
      text: normalizedPatch,
      reason: "Unsupported diff format. Showing raw patch.",
    };
  } catch {
    return {
      kind: "raw",
      text: normalizedPatch,
      reason: "This change could not be laid out, so it is shown as plain text.",
    };
  }
}

/**
 * The file's own name. Git quotes and escapes a name holding a tab, a newline, a quote or a
 * backslash, and the parser decodes it, so this is the name the host knows the file by.
 */
export function resolveFileDiffPath(fileDiff: FileDiffMetadata): string {
  return fileDiff.name ?? fileDiff.prevName ?? "";
}

const filePathCollator = new Intl.Collator(undefined, {
  numeric: true,
  sensitivity: "base",
});

/** The order the files of a diff are shown in. */
export const compareFilePaths = filePathCollator.compare;

/**
 * What the file was called before the change. Only a rename makes it differ from the current
 * path, and the hosts that resolve a diff position against both sides need both names.
 */
export function resolveFileDiffPreviousPath(fileDiff: FileDiffMetadata): string {
  return fileDiff.prevName ?? fileDiff.name ?? "";
}

/** What a change of the file's mode did. It may be all that changed, and no line shows it. */
export function describeFileModeChange({
  mode,
  prevMode,
}: Pick<FileDiffMetadata, "mode" | "prevMode">): string | null {
  if (prevMode === "100644" && mode === "100755") return "Now executable";
  if (prevMode === "100755" && mode === "100644") return "No longer executable";
  return null;
}

const EMPTY_GIT_BLOB_PATTERN = /^(?:e69de29|473a0f4)/;

/**
 * Plain label for a loaded diff entry with no text hunks (binary files, empty files, pure renames),
 * so its header explains why there are no diff lines instead of opening into empty space.
 */
export function describeFileDiffWithoutHunks(fileDiff: ParsedFileDiff): string | null {
  if (fileDiff.cacheKey?.endsWith(":pending") || fileDiff.hunks.length > 0) return null;
  if (fileDiff.type === "rename-pure") return "Renamed";
  const prevId = fileDiff.prevObjectId;
  const nextId = fileDiff.newObjectId;
  if (
    (fileDiff.type === "new" && nextId !== undefined && EMPTY_GIT_BLOB_PATTERN.test(nextId)) ||
    (fileDiff.type === "deleted" && prevId !== undefined && EMPTY_GIT_BLOB_PATTERN.test(prevId))
  ) {
    return "Empty file";
  }
  // Different ids are no proof: with whitespace ignored, a text file can change without hunks.
  return fileDiff.isBinary ? "Binary file" : null;
}

/**
 * Stable across re-renders of the same file, distinct for every block in a
 * patch. A type change (regular file to symlink) arrives as a deletion and an
 * addition of the same path, so the change type is part of the identity.
 */
export function buildFileDiffIdentityKey(fileDiff: FileDiffMetadata): string {
  return `${resolveFileDiffPreviousPath(fileDiff)}\u0000${resolveFileDiffPath(fileDiff)}\u0000${fileDiff.type}`;
}

export function buildFileDiffRenderKey(fileDiff: FileDiffMetadata): string {
  const cacheKey = fileDiff.cacheKey;
  if (!cacheKey) return `${fileDiff.prevName ?? "none"}:${fileDiff.name}`;

  return cacheKey.endsWith(":hydrated") ? cacheKey.slice(0, -":hydrated".length) : cacheKey;
}

function hashFileDiffPart(hash: number, value: string | number | boolean | undefined): number {
  const serialized = value === undefined ? "undefined" : String(value);
  const withLength = fnv1a32(`${typeof value}:${serialized.length}:`, hash);
  return fnv1a32(serialized, withLength);
}

/**
 * Content-only version for CodeView reconciliation. Pierre's cache key includes
 * the whole patch, so using it here would repaint every file when one changes.
 */
export function buildFileDiffContentVersion(fileDiff: FileDiffMetadata): number {
  let hash = FNV_OFFSET_BASIS_32;
  const append = (value: string | number | boolean | undefined) => {
    hash = hashFileDiffPart(hash, value);
  };

  append(fileDiff.name);
  append(fileDiff.prevName);
  append(fileDiff.lang);
  append(fileDiff.newObjectId);
  append(fileDiff.prevObjectId);
  append(fileDiff.mode);
  append(fileDiff.prevMode);
  append(fileDiff.type);
  append(fileDiff.isPartial);
  append(fileDiff.splitLineCount);
  append(fileDiff.unifiedLineCount);

  for (const line of fileDiff.additionLines) append(line);
  for (const line of fileDiff.deletionLines) append(line);
  for (const hunk of fileDiff.hunks) {
    append(hunk.collapsedBefore);
    append(hunk.additionStart);
    append(hunk.additionCount);
    append(hunk.additionLines);
    append(hunk.additionLineIndex);
    append(hunk.deletionStart);
    append(hunk.deletionCount);
    append(hunk.deletionLines);
    append(hunk.deletionLineIndex);
    append(hunk.hunkContext);
    append(hunk.hunkSpecs);
    append(hunk.splitLineStart);
    append(hunk.splitLineCount);
    append(hunk.unifiedLineStart);
    append(hunk.unifiedLineCount);
    append(hunk.noEOFCRAdditions);
    append(hunk.noEOFCRDeletions);
    for (const content of hunk.hunkContent) {
      append(content.type);
      append(content.additionLineIndex);
      append(content.deletionLineIndex);
      append(content.type === "change" ? content.additions : content.lines);
      append(content.type === "change" ? content.deletions : undefined);
    }
  }

  return hash;
}

export function getDiffCollapseIconClassName(fileDiff: FileDiffMetadata): string {
  switch (fileDiff.type) {
    case "new":
      return "text-[var(--diffs-addition-base)]";
    case "deleted":
      return "text-[var(--diffs-deletion-base)]";
    case "change":
    case "rename-pure":
    case "rename-changed":
      return "text-[var(--diffs-modified-base)]";
    default:
      return "text-muted-foreground/80";
  }
}

/**
 * Maps every diff/file surface the @pierre/diffs renderer paints onto the
 * app's code tokens, so themed palettes reach the code body, gutter, and
 * row tints instead of the renderer's bundled colors. Shared by the diff
 * panel and the file preview.
 */
export const DIFF_SURFACE_THEME_UNSAFE_CSS = `
/* In Chromium, trapping horizontal overscroll on a code column also traps
   the vertical part of a diagonal gesture. Let it reach the panel. */
[data-code] {
  overscroll-behavior-x: auto;
}

[data-diffs-header],
[data-diff],
[data-file],
[data-error-wrapper],
[data-virtualizer-buffer] {
  --diffs-header-font-family: var(--font-sans) !important;
  --diffs-font-family: var(--font-mono) !important;
  --diffs-bg: var(--code-background) !important;
  --diffs-light-bg: var(--code-background) !important;
  --diffs-dark-bg: var(--code-background) !important;
  --diffs-token-light-bg: transparent;
  --diffs-token-dark-bg: transparent;

  /* Gutter, context, and row tints all derive from the code surface the diff
     body sits on — mixing from the canvas leaves the gutter looking unthemed
     when a palette separates the two. */
  --diffs-bg-context-override: color-mix(in srgb, var(--code-background) 97%, var(--code-foreground));
  --diffs-bg-hover-override: color-mix(in srgb, var(--code-background) 94%, var(--code-foreground));
  --diffs-bg-separator-override: color-mix(
    in srgb,
    var(--code-background) 95%,
    var(--code-foreground)
  );
  --diffs-bg-buffer-override: color-mix(in srgb, var(--code-background) 90%, var(--code-foreground));

  --diffs-bg-addition-override: light-dark(
    color-mix(in srgb, var(--code-background) 50%, var(--diff-addition)),
    color-mix(in srgb, var(--code-background) 70%, var(--diff-addition))
  );
  --diffs-bg-addition-number-override: light-dark(
    color-mix(in srgb, var(--code-background) 35%, var(--diff-addition)),
    color-mix(in srgb, var(--code-background) 60%, var(--diff-addition))
  );
  --diffs-bg-addition-hover-override: color-mix(in srgb, var(--code-background) 85%, var(--diff-addition));
  --diffs-bg-addition-emphasis-override: color-mix(
    in srgb,
    var(--code-background) 80%,
    var(--diff-addition)
  );

  --diffs-bg-deletion-override: light-dark(
    color-mix(in srgb, var(--code-background) 50%, var(--diff-deletion)),
    color-mix(in srgb, var(--code-background) 70%, var(--diff-deletion))
  );
  --diffs-bg-deletion-number-override: light-dark(
    color-mix(in srgb, var(--code-background) 35%, var(--diff-deletion)),
    color-mix(in srgb, var(--code-background) 60%, var(--diff-deletion))
  );
  --diffs-bg-deletion-hover-override: color-mix(
    in srgb,
    var(--code-background) 85%,
    var(--diff-deletion)
  );
  --diffs-bg-deletion-emphasis-override: color-mix(
    in srgb,
    var(--code-background) 80%,
    var(--diff-deletion)
  );

  background-color: var(--diffs-bg) !important;
  color: var(--code-foreground) !important;
}
`;
