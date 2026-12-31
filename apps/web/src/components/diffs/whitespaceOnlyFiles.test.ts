import { expect, it } from "vite-plus/test";

import { whitespaceOnlyFileCount } from "./whitespaceOnlyFiles";

const changed = (path: string, previousPath: string | null = null) => ({
  path,
  previousPath,
  additions: 1,
  deletions: 0,
});
const status = (files: number, paths: string[] = [], baseRef = "origin/main") => ({
  branchChanges: { baseRef, files, insertions: 0, deletions: 0 },
  workingTree: {
    files: paths.map((path) => ({ path, insertions: 1, deletions: 0 })),
    insertions: 0,
    deletions: 0,
  },
});

it("counts the files a branch changed that the diff leaves out, against the same branch only", () => {
  const source = {
    kind: "branch-range" as const,
    baseRef: "origin/main",
    files: [changed("a.ts"), changed("b.ts")],
  };
  expect(whitespaceOnlyFileCount(source, status(3))).toBe(1);
  expect(whitespaceOnlyFileCount(source, status(2))).toBe(0);
  // The numbers come from two reads, and one may be older.
  expect(whitespaceOnlyFileCount(source, status(1))).toBe(0);
  expect(whitespaceOnlyFileCount(source, status(3, [], "origin/release"))).toBe(0);
  expect(whitespaceOnlyFileCount({ kind: source.kind, baseRef: source.baseRef }, status(3))).toBe(
    0,
  );
});

it("knows a moved file by its old name and a new folder by its files", () => {
  const source = {
    kind: "working-tree" as const,
    baseRef: "HEAD",
    files: [changed("new.ts", "old.ts"), changed("lib/x.ts")],
  };
  expect(
    whitespaceOnlyFileCount(source, status(0, ["old.ts", "new.ts", "lib/", "spaces.ts"])),
  ).toBe(1);
});
