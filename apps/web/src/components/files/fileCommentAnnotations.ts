import type { LineAnnotation, SelectedLineRange } from "@pierre/diffs";

import { fileCommentSectionId, type ReviewCommentContext } from "~/reviewCommentContext";
import { changedLines } from "./mergeFileEdits";

export interface FileCommentAnnotationEntry {
  id: string;
  kind: "draft" | "comment";
  startLine: number;
  endLine: number;
  text: string;
}

export interface FileCommentAnnotationGroup {
  entries: FileCommentAnnotationEntry[];
}

export type FileCommentLineAnnotation = LineAnnotation<FileCommentAnnotationGroup>;

let fileCommentSequence = 0;

export function nextFileCommentId(): string {
  fileCommentSequence += 1;
  return `file-comment-${Date.now()}-${fileCommentSequence}`;
}

export function normalizeFileCommentRange(range: SelectedLineRange): {
  startLine: number;
  endLine: number;
} {
  return {
    startLine: Math.min(range.start, range.end),
    endLine: Math.max(range.start, range.end),
  };
}

export function formatFileCommentRange(startLine: number, endLine: number): string {
  return startLine === endLine ? `L${startLine}` : `L${startLine} to L${endLine}`;
}

export function remapFileCommentAnnotations(
  annotations: ReadonlyArray<FileCommentLineAnnotation>,
): FileCommentLineAnnotation[] {
  return annotations.map((annotation) => ({
    ...annotation,
    metadata: {
      entries: annotation.metadata.entries.map((entry) => {
        const lineCount = entry.endLine - entry.startLine;
        return {
          ...entry,
          endLine: annotation.lineNumber,
          startLine: Math.max(1, annotation.lineNumber - lineCount),
        };
      }),
    },
  }));
}

/** The comments with each one on the line it ends on. */
function onTheirLines(
  entries: ReadonlyArray<FileCommentAnnotationEntry>,
): FileCommentLineAnnotation[] {
  const byLine = new Map<number, FileCommentAnnotationEntry[]>();
  for (const entry of entries) {
    const onLine = byLine.get(entry.endLine);
    if (onLine) onLine.push(entry);
    else byLine.set(entry.endLine, [entry]);
  }
  return Array.from(byLine, ([lineNumber, entries]) => ({ lineNumber, metadata: { entries } }));
}

/** Where these lines are now: still at `start`, or at the only place that reads like them. */
function placeOfLines(
  lines: ReadonlyArray<string>,
  contents: ReadonlyArray<string>,
  start: number,
): number | null {
  const isAt = (place: number) => lines.every((line, index) => contents[place + index] === line);
  if (isAt(start)) return start;
  if (lines.every((line) => line.trim() === "")) return null;
  const places = contents.flatMap((_line, place) => (isAt(place) ? [place] : []));
  return places.length === 1 ? places[0]! : null;
}

/** What a file shows of its comments when it is opened again: those still in the message box. */
export function fileCommentsInMessageBox(
  comments: ReadonlyArray<ReviewCommentContext>,
  relativePath: string,
  contents: string,
): FileCommentLineAnnotation[] {
  const sectionId = fileCommentSectionId(relativePath);
  const lines = contents.split("\n");
  return onTheirLines(
    comments.flatMap((comment): FileCommentAnnotationEntry[] => {
      if (comment.sectionId !== sectionId) return [];
      const quoted = comment.diff.split("\n");
      const place = placeOfLines(quoted, lines, comment.startIndex);
      if (place === null) return [];
      const { id, text } = comment;
      return [{ id, kind: "comment", startLine: place + 1, endLine: place + quoted.length, text }];
    }),
  );
}

/** Moves each comment; those `move` has no place for are left out. */
function moveFileComments(
  annotations: FileCommentLineAnnotation[],
  move: (entry: FileCommentAnnotationEntry) => FileCommentAnnotationEntry | null,
): FileCommentLineAnnotation[] {
  const entries = annotations.flatMap((annotation) => annotation.metadata.entries);
  const moved = entries.map(move);
  if (moved.every((entry, index) => entry === entries[index])) return annotations;
  return onTheirLines(moved.filter((entry) => entry !== null));
}

/**
 * The comments after the file changed on disk, each still on the lines it is about, also when
 * those moved. The next edit quotes each comment's lines again, so one whose lines are different
 * now is no longer shown here; the composer keeps it with the code it was written for. A
 * half-written one is nowhere else and always stays, at the end of the file when that got shorter.
 */
export function fileCommentsAfterReload(
  annotations: FileCommentLineAnnotation[],
  before: string,
  after: string,
): FileCommentLineAnnotation[] {
  if (annotations.length === 0) return annotations;
  const linesBefore = before.split("\n");
  const linesAfter = after.split("\n");
  const change = changedLines(linesBefore, linesAfter);
  const linesAdded = linesAfter.length - linesBefore.length;
  /** Where the lines from `start` up to `end` are now, counted from zero. */
  const placeAfter = (start: number, end: number): number | null => {
    if (end <= change.start) return start;
    if (start >= change.end) return start + linesAdded;
    // Changes above and below: unchanged lines in between are the only ones that read like them.
    const lines = linesBefore.slice(start, end);
    return lines.length === 0 ? null : placeOfLines(lines, linesAfter, start);
  };
  return moveFileComments(annotations, (entry) => {
    const place = placeAfter(entry.startLine - 1, entry.endLine);
    if (place === null && entry.kind === "comment") return null;
    const by = place === null ? 0 : place - (entry.startLine - 1);
    const endLine = Math.min(entry.endLine + by, linesAfter.length);
    const startLine = Math.min(entry.startLine + by, endLine);
    return startLine === entry.startLine && endLine === entry.endLine
      ? entry
      : { ...entry, startLine, endLine };
  });
}
