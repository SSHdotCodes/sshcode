import { describe, expect, it } from "vite-plus/test";
import type { LineAnnotation, SelectedLineRange } from "@pierre/diffs";
import {
  fileCommentsAfterReload,
  formatFileCommentRange,
  nextFileCommentId,
  normalizeFileCommentRange,
  remapFileCommentAnnotations,
  type FileCommentAnnotationEntry,
  type FileCommentLineAnnotation,
} from "./fileCommentAnnotations";

describe("normalizeFileCommentRange", () => {
  it("returns same range when start <= end", () => {
    const range: SelectedLineRange = { start: 5, end: 10 };
    expect(normalizeFileCommentRange(range)).toEqual({ startLine: 5, endLine: 10 });
  });

  it("swaps start and end when start > end", () => {
    const range: SelectedLineRange = { start: 10, end: 5 };
    expect(normalizeFileCommentRange(range)).toEqual({ startLine: 5, endLine: 10 });
  });

  it("handles single-line range", () => {
    const range: SelectedLineRange = { start: 5, end: 5 };
    expect(normalizeFileCommentRange(range)).toEqual({ startLine: 5, endLine: 5 });
  });

  it("handles zero values", () => {
    const range: SelectedLineRange = { start: 0, end: 0 };
    expect(normalizeFileCommentRange(range)).toEqual({ startLine: 0, endLine: 0 });
  });

  it("handles negative values", () => {
    const range: SelectedLineRange = { start: -5, end: -10 };
    expect(normalizeFileCommentRange(range)).toEqual({ startLine: -10, endLine: -5 });
  });
});

describe("formatFileCommentRange", () => {
  it("formats single line as L<line>", () => {
    expect(formatFileCommentRange(5, 5)).toBe("L5");
    expect(formatFileCommentRange(1, 1)).toBe("L1");
    expect(formatFileCommentRange(100, 100)).toBe("L100");
  });

  it("formats range as L<start> to L<end>", () => {
    expect(formatFileCommentRange(5, 10)).toBe("L5 to L10");
    expect(formatFileCommentRange(1, 100)).toBe("L1 to L100");
  });

  it("handles zero", () => {
    expect(formatFileCommentRange(0, 0)).toBe("L0");
    expect(formatFileCommentRange(0, 5)).toBe("L0 to L5");
  });

  it("handles negative numbers", () => {
    expect(formatFileCommentRange(-5, -5)).toBe("L-5");
    expect(formatFileCommentRange(-10, -5)).toBe("L-10 to L-5");
  });
});

describe("nextFileCommentId", () => {
  it("generates unique IDs", () => {
    const id1 = nextFileCommentId();
    const id2 = nextFileCommentId();
    expect(id1).not.toBe(id2);
  });

  it("generates IDs with expected format", () => {
    const id = nextFileCommentId();
    expect(id).toMatch(/^file-comment-\d+-\d+$/);
  });

  it("increments sequence number", () => {
    const id1 = nextFileCommentId();
    const id2 = nextFileCommentId();
    const seq1 = parseInt(id1.split("-").pop()!, 10);
    const seq2 = parseInt(id2.split("-").pop()!, 10);
    expect(seq2).toBe(seq1 + 1);
  });
});

describe("remapFileCommentAnnotations", () => {
  function makeAnnotation(
    lineNumber: number,
    entries: FileCommentAnnotationEntry[],
  ): FileCommentLineAnnotation {
    return {
      lineNumber,
      type: "line",
      metadata: { entries },
    } as FileCommentLineAnnotation;
  }

  function makeEntry(
    id: string,
    startLine: number,
    endLine: number,
    kind: "draft" | "comment" = "comment",
  ): FileCommentAnnotationEntry {
    return { id, kind, startLine, endLine, text: "test comment" };
  }

  it("returns empty array for empty input", () => {
    expect(remapFileCommentAnnotations([])).toEqual([]);
  });

  it("remaps single entry to new line number", () => {
    const entry = makeEntry("e1", 5, 10);
    const annotation = makeAnnotation(20, [entry]);
    const result = remapFileCommentAnnotations([annotation]);
    expect(result).toHaveLength(1);
    expect(result[0]!.metadata.entries).toHaveLength(1);
    const remapped = result[0]!.metadata.entries[0]!;
    expect(remapped.endLine).toBe(20);
    // lineCount = 10 - 5 = 5, so startLine = max(1, 20 - 5) = 15
    expect(remapped.startLine).toBe(15);
  });

  it("remaps multiple entries on same annotation", () => {
    const entry1 = makeEntry("e1", 5, 10);
    const entry2 = makeEntry("e2", 15, 20);
    const annotation = makeAnnotation(30, [entry1, entry2]);
    const result = remapFileCommentAnnotations([annotation]);
    const entries = result[0]!.metadata.entries;
    expect(entries).toHaveLength(2);
    // entry1: lineCount=5, endLine=30, startLine=max(1, 30-5)=25
    expect(entries[0]!.endLine).toBe(30);
    expect(entries[0]!.startLine).toBe(25);
    // entry2: lineCount=5, endLine=30, startLine=max(1, 30-5)=25
    expect(entries[1]!.endLine).toBe(30);
    expect(entries[1]!.startLine).toBe(25);
  });

  it("clamps startLine to minimum 1", () => {
    const entry = makeEntry("e1", 5, 100); // lineCount = 95
    const annotation = makeAnnotation(10, [entry]);
    const result = remapFileCommentAnnotations([annotation]);
    const remapped = result[0]!.metadata.entries[0]!;
    expect(remapped.endLine).toBe(10);
    // startLine = max(1, 10 - 95) = max(1, -85) = 1
    expect(remapped.startLine).toBe(1);
  });

  it("handles single-line entries (lineCount = 0)", () => {
    const entry = makeEntry("e1", 5, 5);
    const annotation = makeAnnotation(20, [entry]);
    const result = remapFileCommentAnnotations([annotation]);
    const remapped = result[0]!.metadata.entries[0]!;
    expect(remapped.endLine).toBe(20);
    expect(remapped.startLine).toBe(20); // max(1, 20 - 0) = 20
  });

  it("preserves entry properties", () => {
    const entry = makeEntry("e1", 5, 10, "draft");
    entry.text = "my custom text";
    const annotation = makeAnnotation(20, [entry]);
    const result = remapFileCommentAnnotations([annotation]);
    const remapped = result[0]!.metadata.entries[0]!;
    expect(remapped.id).toBe("e1");
    expect(remapped.kind).toBe("draft");
    expect(remapped.text).toBe("my custom text");
  });

  it("remaps multiple annotations", () => {
    const entry1 = makeEntry("e1", 5, 10);
    const entry2 = makeEntry("e2", 15, 20);
    const ann1 = makeAnnotation(20, [entry1]);
    const ann2 = makeAnnotation(50, [entry2]);
    const result = remapFileCommentAnnotations([ann1, ann2]);
    expect(result).toHaveLength(2);
    expect(result[0]!.metadata.entries[0]!.endLine).toBe(20);
    expect(result[1]!.metadata.entries[0]!.endLine).toBe(50);
  });

  it("preserves annotation lineNumber", () => {
    const entry = makeEntry("e1", 5, 10);
    const annotation = makeAnnotation(20, [entry]);
    const result = remapFileCommentAnnotations([annotation]);
    expect(result[0]!.lineNumber).toBe(20);
  });

  it("handles entries with startLine === endLine", () => {
    const entry = makeEntry("e1", 10, 10);
    const annotation = makeAnnotation(5, [entry]);
    const result = remapFileCommentAnnotations([annotation]);
    const remapped = result[0]!.metadata.entries[0]!;
    expect(remapped.endLine).toBe(5);
    expect(remapped.startLine).toBe(5); // max(1, 5 - 0) = 5
  });
});

describe("fileCommentsAfterReload", () => {
  const before = "one\ntwo\nthree\nfour";
  const at = (
    kind: FileCommentAnnotationEntry["kind"],
    startLine: number,
    endLine: number,
  ): FileCommentLineAnnotation => ({
    lineNumber: endLine,
    metadata: { entries: [{ id: `${kind}-${endLine}`, kind, startLine, endLine, text: "Why?" }] },
  });

  it("drops a comment whose lines an agent moved or changed", () => {
    expect(fileCommentsAfterReload([at("comment", 2, 3)], before, `new\n${before}`)).toEqual([]);
    expect(fileCommentsAfterReload([at("comment", 2, 3)], before, "one\ntwo\n3\nfour")).toEqual([]);
  });

  it("keeps a comment whose lines are the same, and one that is being written", () => {
    const annotations = [at("comment", 1, 2), at("draft", 3, 3)];
    expect(fileCommentsAfterReload(annotations, before, "one\ntwo\n3\nfour\nfive")).toBe(
      annotations,
    );
  });

  it("drops what sat on a line that no longer exists", () => {
    const annotations = [at("comment", 1, 1), at("comment", 4, 4), at("draft", 4, 4)];
    expect(fileCommentsAfterReload(annotations, before, "one\ntwo")).toEqual([annotations[0]]);
  });
});
