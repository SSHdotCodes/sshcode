import { describe, expect, it } from "vite-plus/test";

import {
  areAllDiffFilesCollapsed,
  opensDiffFileFolded,
  UNFOLDED_DIFF_MAX_FILES,
  UNFOLDED_FILE_MAX_LINES,
  toggleAllDiffFiles,
  withDiffFileFolded,
} from "./diffCollapse";

const FILE_KEYS = ["src/app.ts", "src/index.ts"];
const FIRST_FILE_KEY = FILE_KEYS[0]!;

describe("diff collapse controls", () => {
  it("reports whether every rendered file is collapsed", () => {
    expect(areAllDiffFilesCollapsed(FILE_KEYS, new Set(FILE_KEYS))).toBe(true);
    expect(areAllDiffFilesCollapsed(FILE_KEYS, new Set([FIRST_FILE_KEY]))).toBe(false);
    expect(areAllDiffFilesCollapsed([], new Set())).toBe(false);
  });

  it("collapses all files when any rendered file is expanded", () => {
    expect(toggleAllDiffFiles(FILE_KEYS, new Set([FIRST_FILE_KEY]))).toEqual(new Set(FILE_KEYS));
  });

  it("expands all files when every rendered file is collapsed", () => {
    expect(toggleAllDiffFiles(FILE_KEYS, new Set(FILE_KEYS))).toEqual(new Set());
  });

  it("folds or unfolds one file, and keeps the set when it is that way already", () => {
    const folded = new Set([FIRST_FILE_KEY]);
    expect(withDiffFileFolded(folded, "src/index.ts", true)).toEqual(new Set(FILE_KEYS));
    expect(withDiffFileFolded(folded, FIRST_FILE_KEY, false)).toEqual(new Set());
    expect(withDiffFileFolded(folded, FIRST_FILE_KEY, true)).toBe(folded);
  });

  it("opens small files unfolded even when diffFilesCollapsed is enabled", () => {
    expect(
      opensDiffFileFolded({
        diffFilesCollapsed: true,
        fileCount: 2,
        changedLineCount: 11,
      }),
    ).toBe(false);
    expect(
      opensDiffFileFolded({
        diffFilesCollapsed: true,
        fileCount: UNFOLDED_DIFF_MAX_FILES,
        changedLineCount: UNFOLDED_FILE_MAX_LINES,
      }),
    ).toBe(false);
  });

  it("keeps big files and files of larger or truncated diffs folded when diffFilesCollapsed is enabled", () => {
    expect(
      opensDiffFileFolded({
        diffFilesCollapsed: true,
        fileCount: UNFOLDED_DIFF_MAX_FILES + 1,
        changedLineCount: 50,
      }),
    ).toBe(true);
    expect(
      opensDiffFileFolded({
        diffFilesCollapsed: true,
        fileCount: 3,
        changedLineCount: UNFOLDED_FILE_MAX_LINES + 1,
      }),
    ).toBe(true);
    expect(
      opensDiffFileFolded({
        diffFilesCollapsed: true,
        fileCount: 2,
        changedLineCount: 20,
        truncated: true,
      }),
    ).toBe(true);
  });

  it("never opens a file folded when diffFilesCollapsed is disabled", () => {
    expect(
      opensDiffFileFolded({
        diffFilesCollapsed: false,
        fileCount: 50,
        changedLineCount: 5000,
        truncated: true,
      }),
    ).toBe(false);
  });
});
