import type { LineAnnotation, SelectedLineRange } from "@pierre/diffs";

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

/**
 * The comments that still fit after the file changed on disk. The next edit quotes each comment's
 * lines again, so one whose lines are different now is no longer shown here; the composer keeps
 * it with the code it was written for. A half-written one goes only when its line is gone.
 */
export function fileCommentsAfterReload(
  annotations: FileCommentLineAnnotation[],
  before: string,
  after: string,
): FileCommentLineAnnotation[] {
  if (annotations.length === 0) return annotations;
  const linesBefore = before.split("\n");
  const linesAfter = after.split("\n");
  const fits = (entry: FileCommentAnnotationEntry) =>
    entry.endLine <= linesAfter.length &&
    (entry.kind === "draft" ||
      linesBefore
        .slice(entry.startLine - 1, entry.endLine)
        .every((line, index) => line === linesAfter[entry.startLine - 1 + index]));
  if (annotations.every((annotation) => annotation.metadata.entries.every(fits))) {
    return annotations;
  }
  return annotations.flatMap((annotation) => {
    const entries = annotation.metadata.entries.filter(fits);
    return entries.length > 0 ? [{ ...annotation, metadata: { entries } }] : [];
  });
}
