import {
  createFileHeaderElement,
  DiffHunksRenderer,
  getFiletypeFromFileName,
  hydratePartialDiff,
} from "@pierre/diffs";
import { describe, expect, it } from "vite-plus/test";
import { resolveDiffReviewPosition } from "../reviewCommentContext";
import {
  buildFileDiffContentVersion,
  buildFileDiffIdentityKey,
  buildFileDiffRenderKey,
  buildPatchCacheKey,
  describeFileDiffWithoutHunks,
  describeFileModeChange,
  getDiffLineStat,
  getRenderablePatch,
  resolveFileDiffPath,
  resolveFileDiffPreviousPath,
} from "./diffRendering";

describe("the language of a file", () => {
  it.each([
    ["Cargo.lock", "toml"],
    ["packages/api/composer.lock", "json"],
    ["apps/web/.env.local", "dotenv"],
    ["home/.zshrc", "zsh"],
    ["ci/Jenkinsfile", "groovy"],
    ["public/icon.svg", "xml"],
    ["ios/App/AppDelegate.m", "objective-c"],
    ["src/a.ts", "typescript"],
    ["Makefile", "makefile"],
    ["LICENSE", "text"],
  ])("knows %s by its name", (path, language) => {
    expect(getFiletypeFromFileName(path)).toBe(language);
  });
});

describe("buildPatchCacheKey", () => {
  it("normalizes outer whitespace before hashing", () => {
    const patch = "diff --git a/a.ts b/a.ts\n+console.log('hello')";

    expect(buildPatchCacheKey(`\n${patch}\n`)).toBe(buildPatchCacheKey(patch));
  });

  it("changes when diff content changes", () => {
    const before = "diff --git a/a.ts b/a.ts\n+console.log('hello')";
    const after = "diff --git a/a.ts b/a.ts\n+console.log('hello world')";

    expect(buildPatchCacheKey(before)).not.toBe(buildPatchCacheKey(after));
  });

  it("changes when cache scope changes", () => {
    const patch = "diff --git a/a.ts b/a.ts\n+console.log('hello')";

    expect(buildPatchCacheKey(patch, "diff-panel:light")).not.toBe(
      buildPatchCacheKey(patch, "diff-panel:dark"),
    );
  });
});

describe("getRenderablePatch", () => {
  it.each([
    ["unified", false],
    ["split", true],
  ] as const)(
    "renders a %s diff when the last line left in a file loses its newline",
    async (diffStyle, oldMissingNewline) => {
      // git diff -w after shortening a new project's README to just its heading.
      const patch = [
        "diff --git a/README.md b/README.md",
        "--- a/README.md",
        "+++ b/README.md",
        "@@ -1,4 +1 @@",
        "-logo",
        " # Lantern",
        "\\ No newline at end of file",
        "-",
        "-Created in SSHCode.",
        ...(oldMissingNewline ? ["\\ No newline at end of file"] : []),
        "",
      ].join("\n");
      const parsed = getRenderablePatch(patch);
      if (parsed?.kind !== "files") throw new Error("Expected a parsed diff.");
      const file = parsed.files[0]!;
      const renderer = new DiffHunksRenderer({ diffStyle });
      try {
        await renderer.asyncRender(file);
      } finally {
        renderer.cleanUp();
      }
      const original = "logo\n# Lantern\n\nCreated in SSHCode." + (oldMissingNewline ? "" : "\n");
      expect(file.deletionLines.join("")).toBe(original);
      expect(file.deletionCharacterCount).toBe(original.length);
      expect(file.additionLines).toEqual(["# Lantern"]);
      expect(file.hunks[0]).toMatchObject({
        noEOFCRAdditions: true,
        noEOFCRDeletions: oldMissingNewline,
      });
      expect(getDiffLineStat(parsed.files)).toEqual({ additions: 0, deletions: 3 });
    },
  );

  it("hides indentation changes around inserted JSX without moving review lines", () => {
    const patch = [
      "diff --git a/item.tsx b/item.tsx",
      "--- a/item.tsx",
      "+++ b/item.tsx",
      "@@ -40,5 +40,7 @@",
      ' <ItemContent className="min-w-0">',
      "-  <ItemTitle>",
      '-    <h4 className="wrap-break-word">{name}</h4>',
      "-  </ItemTitle>",
      "+  {showName && (",
      "+    <ItemTitle>",
      '+      <h4 className="wrap-break-word">{name}</h4>',
      "+    </ItemTitle>",
      "+  )}",
      " </ItemContent>",
      "@@ -80 +82 @@",
      "-const value = 1;",
      "+const value = 2;",
    ].join("\n");
    const shown = getRenderablePatch(patch, "pr", { compactPartialHunkOffsets: true });
    const hidden = getRenderablePatch(patch, "pr", {
      compactPartialHunkOffsets: true,
      ignoreWhitespace: true,
    });
    expect(shown?.kind).toBe("files");
    expect(hidden?.kind).toBe("files");
    if (shown?.kind !== "files" || hidden?.kind !== "files") return;
    expect(getDiffLineStat(shown.files)).toEqual({ additions: 6, deletions: 4 });
    expect(getDiffLineStat(hidden.files)).toEqual({ additions: 3, deletions: 1 });
    const file = hidden.files[0]!;
    expect(file.additionLines).toEqual(shown.files[0]!.additionLines);
    expect(file.deletionLines).toEqual(shown.files[0]!.deletionLines);
    expect(file.cacheKey).not.toBe(shown.files[0]!.cacheKey);
    expect(resolveDiffReviewPosition(hidden.sourceFiles[0]!, 43, "additions")).toEqual({
      kind: "added",
      newLine: 43,
    });
    expect(resolveDiffReviewPosition(hidden.sourceFiles[0]!, 42, "deletions")).toEqual({
      kind: "deleted",
      oldLine: 42,
    });
    expect(file.hunks[0]?.hunkContent).toContainEqual({
      type: "context",
      lines: 3,
      additionLineIndex: 2,
      deletionLineIndex: 1,
    });
    expect(resolveDiffReviewPosition(file, 41, "additions")).toEqual({
      kind: "added",
      newLine: 41,
    });
    expect(resolveDiffReviewPosition(file, 43, "additions")).toEqual({
      kind: "context",
      oldLine: 42,
      newLine: 43,
      side: "right",
    });
    expect(resolveDiffReviewPosition(file, 42, "deletions")).toEqual({
      kind: "context",
      oldLine: 42,
      newLine: 43,
      side: "left",
    });
    expect(file.hunks[1]).toMatchObject({
      additionStart: 82,
      deletionStart: 80,
      splitLineStart: 7,
      unifiedLineStart: 7,
    });
    const prefix = "unchanged\n".repeat(39);
    const gap = "unchanged\n".repeat(35);
    const hydrated = hydratePartialDiff("clone", file, {
      oldFile: {
        name: file.name,
        contents: prefix + file.deletionLines.slice(0, 5).join("") + gap + "const value = 1;\n",
      },
      newFile: {
        name: file.name,
        contents: prefix + file.additionLines.slice(0, 7).join("") + gap + "const value = 2;\n",
      },
    });
    expect(getDiffLineStat([hydrated])).toEqual({ additions: 3, deletions: 1 });
    expect(resolveDiffReviewPosition(hydrated, 43, "additions")).toEqual(
      resolveDiffReviewPosition(file, 43, "additions"),
    );
  });

  it.each([
    ["  const x = 1;\t", "\tconst x=1;", 0, 0],
    ["const x = 1;", "const x = 2;", 1, 1],
    ["const x = 1;", "const x = 1;\n", 1, 0],
  ])("filters whitespace in %j to %j", (before, after, additions, deletions) => {
    const patch = [
      "diff --git a/example.ts b/example.ts",
      "--- a/example.ts",
      "+++ b/example.ts",
      `@@ -1 +1,${after.split("\n").length} @@`,
      `-${before}`,
      ...after.split("\n").map((line) => `+${line}`),
      "",
    ].join("\n");
    const filtered = getRenderablePatch(patch, "pr", { ignoreWhitespace: true });
    expect(filtered?.kind).toBe("files");
    if (filtered?.kind !== "files") return;
    expect(getDiffLineStat(filtered.files)).toEqual({ additions, deletions });
  });

  it.each(["+", "-"])("keeps %s blank lines without a final newline", (sign) => {
    const parsed = getRenderablePatch(
      [
        "diff --git a/blank.txt b/blank.txt",
        "--- a/blank.txt",
        "+++ b/blank.txt",
        sign === "+" ? "@@ -0,0 +1 @@" : "@@ -1 +0,0 @@",
        `${sign}  `,
        "\\ No newline at end of file",
      ].join("\n"),
      "pr",
      { ignoreWhitespace: true },
    );
    expect(parsed?.kind).toBe("files");
    if (parsed?.kind !== "files") return;
    expect(getDiffLineStat(parsed.files)).toEqual({
      additions: sign === "+" ? 1 : 0,
      deletions: sign === "-" ? 1 : 0,
    });
  });

  it.each([
    ["a/example.ts", "a/example.ts", "change"],
    ["b/example.ts", "b/example.ts", "change"],
    ["a/before.ts", "b/after.ts", "rename-changed"],
  ])("preserves repository paths from %s to %s", (previousPath, path, type) => {
    const parsed = getRenderablePatch(
      [
        `diff --git a/${previousPath} b/${path}`,
        ...(previousPath === path
          ? []
          : ["similarity index 50%", `rename from ${previousPath}`, `rename to ${path}`]),
        `--- a/${previousPath}`,
        `+++ b/${path}`,
        "@@ -1 +1 @@",
        "-before",
        "+after",
      ].join("\n"),
    );
    expect(parsed?.kind).toBe("files");
    if (parsed?.kind !== "files") return;
    const file = parsed.files[0];
    expect(file).toBeDefined();
    if (!file) return;
    expect(resolveFileDiffPath(file)).toBe(path);
    expect(resolveFileDiffPreviousPath(file)).toBe(previousPath);
    expect(buildFileDiffIdentityKey(file)).toBe(`${previousPath}\0${path}\0${type}`);
  });

  it("compacts partial hunk render offsets for virtualized review diffs", () => {
    const patch = [
      "diff --git a/example.ts b/example.ts",
      "index 1111111..2222222 100644",
      "--- a/example.ts",
      "+++ b/example.ts",
      "@@ -48,4 +48,4 @@",
      " context",
      "-before",
      "+after",
      " context",
      " context",
      "@@ -80,3 +80,4 @@",
      " context",
      "+added",
      " context",
      " context",
    ].join("\n");

    const parsed = getRenderablePatch(patch, "review", {
      compactPartialHunkOffsets: true,
    });
    expect(parsed?.kind).toBe("files");
    if (parsed?.kind !== "files") return;

    const file = parsed.files[0];
    expect(file?.hunks[0]?.collapsedBefore).toBe(47);
    expect(file?.hunks[0]?.unifiedLineStart).toBe(0);
    expect(file?.hunks[1]?.collapsedBefore).toBeGreaterThan(0);
    expect(file?.hunks[1]?.unifiedLineStart).toBe(file?.hunks[0]?.unifiedLineCount);
    expect(file?.unifiedLineCount).toBe(
      file?.hunks.reduce((total, hunk) => total + hunk.unifiedLineCount, 0),
    );
  });

  it("shows the blank lines a diff ends with", () => {
    const patch = "--- a/f\n+++ b/f\n@@ -1,4 +1,4 @@\n-a\n+b\n x\n \n \n";
    const rendered = getRenderablePatch(patch);
    if (rendered?.kind !== "files") throw new Error("Expected a parsed diff.");
    expect(rendered.files[0]!.additionLines.map((line) => line.trimEnd())).toEqual([
      "b",
      "x",
      "",
      "",
    ]);
    expect(rendered.files[0]!.hunks[0]!.additionCount).toBe(4);
  });

  it("retains source-file offsets for checkpoint diffs", () => {
    const patch = [
      "diff --git a/example.ts b/example.ts",
      "--- a/example.ts",
      "+++ b/example.ts",
      "@@ -48,1 +48,1 @@",
      "-before",
      "+after",
    ].join("\n");

    const parsed = getRenderablePatch(patch, "checkpoint");
    expect(parsed?.kind).toBe("files");
    if (parsed?.kind !== "files") return;
    expect(parsed.files[0]?.hunks[0]?.unifiedLineStart).toBe(47);
  });
});

describe("diff file reconciliation", () => {
  it("keeps Pierre's render key stable when a partial diff hydrates", () => {
    const patch = [
      "diff --git a/example.ts b/example.ts",
      "--- a/example.ts",
      "+++ b/example.ts",
      "@@ -1 +1 @@",
      "-before",
      "+after",
    ].join("\n");
    const parsed = getRenderablePatch(patch, "hydrated-key");
    expect(parsed?.kind).toBe("files");
    if (parsed?.kind !== "files") return;

    const file = parsed.files[0];
    expect(file).toBeDefined();
    if (!file) return;
    const key = buildFileDiffRenderKey(file);
    file.cacheKey = `${file.cacheKey}:hydrated`;

    expect(buildFileDiffRenderKey(file)).toBe(key);
  });

  it("gives a type change its own identity per block", () => {
    const patch = [
      "diff --git a/AGENTS.md b/AGENTS.md",
      "deleted file mode 100644",
      "--- a/AGENTS.md",
      "+++ /dev/null",
      "@@ -1 +0,0 @@",
      "-duplicated instructions",
      "diff --git a/AGENTS.md b/AGENTS.md",
      "new file mode 120000",
      "--- /dev/null",
      "+++ b/AGENTS.md",
      "@@ -0,0 +1 @@",
      "+CLAUDE.md",
    ].join("\n");
    const parsed = getRenderablePatch(patch, "type-change");
    expect(parsed?.kind).toBe("files");
    if (parsed?.kind !== "files") return;
    const [deleted, added] = parsed.files;
    expect(deleted?.type).toBe("deleted");
    expect(added?.type).toBe("new");
    if (!deleted || !added) return;

    expect(buildFileDiffIdentityKey(deleted)).not.toBe(buildFileDiffIdentityKey(added));
    expect(new Set(parsed.files.map(buildFileDiffIdentityKey)).size).toBe(parsed.files.length);
  });

  it("keeps identities stable and versions local to the changed file", () => {
    const patch = (secondLine: string) =>
      [
        "diff --git a/unchanged.ts b/unchanged.ts",
        "--- a/unchanged.ts",
        "+++ b/unchanged.ts",
        "@@ -1 +1 @@",
        "-before",
        "+after",
        "diff --git a/changed.ts b/changed.ts",
        "--- a/changed.ts",
        "+++ b/changed.ts",
        "@@ -1 +1 @@",
        "-old",
        `+${secondLine}`,
      ].join("\n");
    const before = getRenderablePatch(patch("new"), "before");
    const after = getRenderablePatch(patch("newer"), "after");
    expect(before?.kind).toBe("files");
    expect(after?.kind).toBe("files");
    if (before?.kind !== "files" || after?.kind !== "files") return;

    const [beforeUnchanged, beforeChanged] = before.files;
    const [afterUnchanged, afterChanged] = after.files;
    expect(beforeUnchanged).toBeDefined();
    expect(beforeChanged).toBeDefined();
    expect(afterUnchanged).toBeDefined();
    expect(afterChanged).toBeDefined();
    if (!beforeUnchanged || !beforeChanged || !afterUnchanged || !afterChanged) return;

    expect(buildFileDiffIdentityKey(afterUnchanged)).toBe(
      buildFileDiffIdentityKey(beforeUnchanged),
    );
    expect(buildFileDiffIdentityKey(afterChanged)).toBe(buildFileDiffIdentityKey(beforeChanged));
    expect(buildFileDiffContentVersion(afterUnchanged)).toBe(
      buildFileDiffContentVersion(beforeUnchanged),
    );
    expect(buildFileDiffContentVersion(afterChanged)).not.toBe(
      buildFileDiffContentVersion(beforeChanged),
    );
  });
});

describe("getDiffLineStat", () => {
  it("totals additions and deletions across every file and hunk", () => {
    const patch = [
      "diff --git a/example.ts b/example.ts",
      "--- a/example.ts",
      "+++ b/example.ts",
      "@@ -1,2 +1,3 @@",
      "-before",
      "+after",
      "+added",
      " context",
      "@@ -10,2 +11,1 @@",
      "-removed",
      " context",
      "diff --git a/README.md b/README.md",
      "--- a/README.md",
      "+++ b/README.md",
      "@@ -1 +1,2 @@",
      " title",
      "+description",
    ].join("\n");

    const parsed = getRenderablePatch(patch);
    expect(parsed?.kind).toBe("files");
    if (parsed?.kind !== "files") return;

    expect(getDiffLineStat(parsed.files)).toEqual({ additions: 3, deletions: 2 });
  });
});

describe("a file whose name a patch header cannot carry plainly", () => {
  /** How git writes such a name, and so how every provider's patch arrives here. */
  const quotedPatch = (written: string) =>
    [
      `diff --git "a/${written}" "b/${written}"`,
      "index 1111111..2222222 100644",
      `--- "a/${written}"`,
      `+++ "b/${written}"`,
      "@@ -1 +1 @@",
      "-before",
      "+after",
      "",
    ].join("\n");

  const pathOf = (patch: string) => {
    const parsed = getRenderablePatch(patch, "review");
    expect(parsed?.kind).toBe("files");
    if (parsed?.kind !== "files") throw new Error("patch did not parse as files");
    const file = parsed.files[0];
    expect(file).toBeDefined();
    if (!file) throw new Error("patch carried no file");
    return resolveFileDiffPath(file);
  };

  it("is the name the host knows, not the part of it before the tab", () => {
    // The path is what a viewed mark, a review comment and a file read are all asked for by, so a
    // name read short is a mark put on a path the host has never heard of.
    expect(pathOf(quotedPatch("tab\\tfile.txt"))).toBe("tab\tfile.txt");
  });

  it("is the name the host knows, not the part of it before the newline", () => {
    expect(pathOf(quotedPatch("line\\nfile.txt"))).toBe("line\nfile.txt");
  });

  it("keeps a backslash the name really has", () => {
    expect(pathOf(quotedPatch("back\\\\slash.txt"))).toBe("back\\slash.txt");
  });

  it("reads the octal a host with core.quotePath on writes for a name outside ASCII", () => {
    expect(pathOf(quotedPatch("caf\\303\\251/r\\303\\251sum\\303\\251.ts"))).toBe("café/résumé.ts");
  });

  it("reads both sides of a rename under the names they really have", () => {
    const patch = [
      'diff --git "a/old\\tname.ts" "b/new\\tname.ts"',
      "similarity index 90%",
      'rename from "old\\tname.ts"',
      'rename to "new\\tname.ts"',
      "",
    ].join("\n");

    const parsed = getRenderablePatch(patch, "review");
    expect(parsed?.kind).toBe("files");
    if (parsed?.kind !== "files") return;
    const file = parsed.files[0];
    expect(file).toBeDefined();
    if (!file) return;

    expect(resolveFileDiffPath(file)).toBe("new\tname.ts");
    expect(resolveFileDiffPreviousPath(file)).toBe("old\tname.ts");
  });

  it("ignores whitespace on a rewritten file with shared and unique lines", () => {
    const oldLines = ["const keep = 1;", "const oldOnly = 2;", "const alsoKeep = 3;"];
    const newLines = ["  const keep = 1;", "const newOnly = 4;", "const alsoKeep = 3;"];
    const patch = [
      "diff --git a/big.ts b/big.ts",
      "--- a/big.ts",
      "+++ b/big.ts",
      `@@ -1,${oldLines.length} +1,${newLines.length} @@`,
      ...oldLines.map((line) => `-${line}`),
      ...newLines.map((line) => `+${line}`),
      "",
    ].join("\n");

    const hidden = getRenderablePatch(patch, "pr", { ignoreWhitespace: true });
    expect(hidden?.kind).toBe("files");
    if (hidden?.kind !== "files") return;
    expect(getDiffLineStat(hidden.files)).toEqual({ additions: 1, deletions: 1 });
  });
});

describe("files without a changed line", () => {
  it("say what changed instead of -0 +0", () => {
    const parsed = getRenderablePatch(
      [
        "diff --git a/run.sh b/run.sh",
        "old mode 100644",
        "new mode 100755",
        "diff --git a/old.ts b/new.ts",
        "similarity index 100%",
        "rename from old.ts",
        "rename to new.ts",
        "diff --git a/a.ts b/a.ts",
        "--- a/a.ts",
        "+++ b/a.ts",
        "@@ -1 +1,2 @@",
        " one",
        "+two",
        "",
      ].join("\n"),
      "no-lines",
    );
    if (parsed?.kind !== "files") throw new Error("Not parsed.");
    const counts = parsed.files.map((fileOrDiff) => {
      const header = createFileHeaderElement({ fileOrDiff, mode: "default", stickyHeader: false });
      return JSON.stringify(header).match(/[+-]\d+(?=")/g);
    });
    expect(counts).toEqual([null, null, ["+1"]]);
    expect(parsed.files.map(describeFileModeChange)).toEqual(["Now executable", null, null]);
    expect(describeFileModeChange({ mode: "100644", prevMode: "100755" })).toBe(
      "No longer executable",
    );
  });

  it("labels binary, empty, and pure-rename diffs that have no hunks", () => {
    const parsed = getRenderablePatch(
      [
        "diff --git a/media/photo.png b/media/photo.png",
        "index 54aab6b..b5a4d15 100644",
        "Binary files a/media/photo.png and b/media/photo.png differ",
        "diff --git a/empty.txt b/empty.txt",
        "new file mode 100644",
        "index 0000000..e69de29",
        "diff --git a/old.ts b/new.ts",
        "similarity index 100%",
        "rename from old.ts",
        "rename to new.ts",
        "diff --git a/run.sh b/run.sh",
        "old mode 100644",
        "new mode 100755",
        "",
      ].join("\n"),
      "no-hunks",
    );
    if (parsed?.kind !== "files") throw new Error("Not parsed.");
    expect(parsed.files.map(describeFileDiffWithoutHunks)).toEqual([
      "Binary file",
      "Empty file",
      "Renamed",
      null,
    ]);
  });

  it("calls a file binary only when Git says so", () => {
    // What `git diff --ignore-all-space` gives for a script that became executable and got
    // spaces at the end of a line, beside a program that changed.
    const parsed = getRenderablePatch(
      [
        "diff --git a/run.sh b/run.sh",
        "old mode 100644",
        "new mode 100755",
        "index 32c95e0..b1b8c0f",
        "diff --git a/tool b/tool",
        "old mode 100644",
        "new mode 100755",
        "index a7c2b11..0f3d4e5",
        "Binary files a/tool and b/tool differ",
        "diff --git a/data.bin b/data.bin",
        "index 54aab6b..b5a4d15 100644",
        "GIT binary patch",
        "literal 3",
        "KcmZQz",
        "",
      ].join("\n"),
      "whitespace",
    );
    if (parsed?.kind !== "files") throw new Error("Not parsed.");
    expect(
      parsed.files.map((file) => [
        describeFileModeChange(file),
        describeFileDiffWithoutHunks(file),
      ]),
    ).toEqual([
      ["Now executable", null],
      ["Now executable", "Binary file"],
      [null, "Binary file"],
    ]);
  });
});

it.each(["additions", "deletions"] as const)(
  "keeps %s on the correct side of an identical context line when hiding whitespace",
  (side) => {
    const adding = side === "additions";
    const patch = [
      "--- a/file.txt",
      "+++ b/file.txt",
      "@@ -1 +1 @@",
      "-old",
      "+  old",
      adding ? "@@ -5 +5,2 @@" : "@@ -5,2 +5 @@",
      adding ? "+same" : "-same",
      " same",
    ].join("\n");
    const rendered = getRenderablePatch(patch, "review", { ignoreWhitespace: true });
    if (rendered?.kind !== "files") throw new Error("Missing review diff");
    const file = rendered.files[0]!;
    expect(resolveDiffReviewPosition(file, 5, side)).toEqual(
      adding ? { kind: "added", newLine: 5 } : { kind: "deleted", oldLine: 5 },
    );
    expect(file.hunks[1]?.unifiedLineStart).toBe(
      rendered.sourceFiles[0]!.hunks[1]!.unifiedLineStart - 1,
    );
  },
);
