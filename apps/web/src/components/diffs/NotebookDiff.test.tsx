// @vitest-environment jsdom
import { parseDiffFromFile, parsePatchFiles, type FileDiffMetadata } from "@pierre/diffs";
import type { CodeViewProps } from "@pierre/diffs/react";
import { act, useRef, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { buildFileDiffContentVersion } from "../../lib/diffRendering";
import { notebookDiff, turnNotebookLoader } from "../../lib/notebookDiff";
import { StyledDiffCodeView } from "./StyledDiffCodeView";

vi.mock("~/hooks/usePrivacyMode", () => ({
  usePrivacyMode: () => false,
  usePrivacyLabel: () => undefined,
}));
vi.mock("../DiffWorkerPoolProvider", () => ({
  DiffWorkerPoolProvider: ({ children }: { children: ReactNode }) => children,
}));
// The virtual scroller needs real layout. Show its two sets of lines with its actual header.
// Like the real one, it keeps the item it has until the version of that item changes.
vi.mock("@pierre/diffs/react", () => ({
  CodeView: (props: CodeViewProps<undefined, undefined>) => {
    const kept = useRef(new Map<string, NonNullable<typeof props.items>[number]>());
    return props.items?.map((next) => {
      const held = kept.current.get(next.id);
      const item =
        held && held.version !== undefined && held.version === next.version ? held : next;
      kept.current.set(item.id, item);
      return item.type === "diff" ? (
        <section key={item.id}>
          {props.renderHeaderFilenameSuffix?.(item)}
          {props.renderHeaderMetadata?.(item)}
          {!item.collapsed && (
            <>
              <pre>{item.fileDiff.deletionLines.join("")}</pre>
              <pre>{item.fileDiff.additionLines.join("")}</pre>
            </>
          )}
        </section>
      ) : null;
    });
  },
}));

const notebook = (line: string, output: string) => ({
  name: "example.ipynb",
  contents:
    JSON.stringify(
      {
        cells: [
          { cell_type: "markdown", source: "# Summary" },
          { cell_type: "code", source: ["a = 1\n", line], outputs: [{ text: output }] },
          { cell_type: "raw", source: "notes" },
        ],
      },
      null,
      1,
    ) + "\n",
});
const oldFile = notebook("b = 2", "old output");
const newFile = notebook("b = 3", "new output");
let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});
const lines = () => Array.from(document.querySelectorAll("pre"), (pre) => pre.textContent);
const switchTo = async (name: string) => {
  const button = [...document.querySelectorAll("button")].find((item) => item.textContent === name);
  expect(button).toBeDefined();
  await act(async () => button!.click());
};
const show = (
  fileDiff: FileDiffMetadata,
  loadDiffFiles = async () => ({ oldFile, newFile }),
  collapsed = false,
) =>
  act(async () =>
    root.render(
      <StyledDiffCodeView
        items={[
          {
            type: "diff",
            id: "notebook",
            fileDiff,
            collapsed,
            version: buildFileDiffContentVersion(fileDiff) + Number(collapsed),
          },
        ]}
        options={{ loadDiffFiles }}
      />,
    ),
  );

it("shows cells line by line without outputs, with a round trip to the original JSON", async () => {
  const raw = parseDiffFromFile(oldFile, newFile);
  await show(raw);
  expect(lines()[0]).toContain("a = 1\nb = 2");
  expect(lines()[1]).toContain("a = 1\nb = 3");
  expect(lines()[1]).toContain("# Summary");
  expect(lines()[1]).toContain("notes");
  expect(document.body.textContent).not.toContain("new output");
  await switchTo("Raw");
  expect(lines()).toEqual([oldFile.contents, newFile.contents]);
  await switchTo("Cells");
  expect(document.body.textContent).not.toContain("old output");
});

const partial = parsePatchFiles(
  [
    "--- a/example.ipynb",
    "+++ b/example.ipynb",
    "@@ -11 +11 @@",
    '-    "b = 2"',
    '+    "b = 3"',
    "@@ -15 +15 @@",
    '-     "text": "old output"',
    '+     "text": "new output"',
    "",
  ].join("\n"),
)[0]!.files[0]!;

it("reads both versions for a partial Git patch only after the file opens", async () => {
  const raw = partial;
  const load = vi.fn(async () => ({ oldFile, newFile }));
  await show(raw, load, true);
  expect(load).not.toHaveBeenCalled();
  await show(raw, load);
  expect(lines()[1]).toContain("a = 1\nb = 3");
  expect(load).toHaveBeenCalledTimes(1);
});

it("stays as chosen when the patch is read again for another file or theme", async () => {
  const load = vi.fn(async () => ({ oldFile, newFile }));
  const readAgain = () => structuredClone(partial);
  await show(readAgain(), load);
  // Nothing is fetched again either, so the raw JSON cannot flash meanwhile.
  await show(readAgain(), load);
  expect(lines()[1]).toContain("a = 1\nb = 3");
  expect(load).toHaveBeenCalledTimes(1);

  await switchTo("Raw");
  await show(readAgain(), load);
  expect(lines()).toEqual([partial.deletionLines.join(""), partial.additionLines.join("")]);
  await switchTo("Cells");
  expect(lines()[1]).toContain("a = 1\nb = 3");
  expect(load).toHaveBeenCalledTimes(1);
});

it("stays raw when the notebook itself changes", async () => {
  await show(parseDiffFromFile(oldFile, newFile));
  await switchTo("Raw");
  const edited = notebook("b = 4", "new output");
  await show(parseDiffFromFile(oldFile, edited));
  expect(lines()[1]).toBe(edited.contents);
  await switchTo("Cells");
  expect(lines()[1]).toContain("a = 1\nb = 4");
});

it("explains output-only changes, and leaves malformed notebooks readable as raw diffs", async () => {
  await show(parseDiffFromFile(oldFile, notebook("b = 2", "different output")));
  expect(document.body.textContent).toContain("No cell changes");
  await switchTo("Raw");
  expect(lines()[1]).toContain("different output");
  await show(parseDiffFromFile(oldFile, { ...newFile, contents: "{broken" }));
  expect(lines()[1]).toContain("{broken");
  expect(document.querySelector("button")).toBeNull();
});

it("compares new and deleted notebooks even with no checkout", async () => {
  const added = await notebookDiff(parseDiffFromFile(null, newFile));
  const removed = await notebookDiff(parseDiffFromFile(oldFile, null));
  expect(added?.additionLines.join("")).toContain("b = 3");
  expect(added?.deletionLines).toEqual([]);
  expect(removed?.deletionLines.join("")).toContain("b = 2");
  expect(removed?.additionLines).toEqual([]);
});

it("uses the saved turn's context and ignores a different or stale file", async () => {
  const oldLines = oldFile.contents.trimEnd().split("\n");
  const newLines = newFile.contents.trimEnd().split("\n");
  const full = [
    "--- a/example.ipynb",
    "+++ b/example.ipynb",
    `@@ -1,${oldLines.length} +1,${newLines.length} @@`,
    ...oldLines.flatMap((line, i) =>
      line === newLines[i] ? [" " + line] : ["-" + line, "+" + newLines[i]],
    ),
    "",
  ].join("\n");
  const saved = await notebookDiff(
    partial,
    turnNotebookLoader(async () => full),
  );
  expect(saved?.additionLines.join("")).toContain("a = 1\nb = 3");
  expect(
    await notebookDiff(
      partial,
      turnNotebookLoader(async () => full.replaceAll("example.", "other.")),
    ),
  ).toBeNull();
  expect(
    await notebookDiff(partial, async () => ({ oldFile, newFile: notebook("b = 99", "changed") })),
  ).toBeNull();
  expect(
    await notebookDiff(partial, async () => {
      throw new Error("Revision unavailable");
    }),
  ).toBeNull();
});

it("does not let a late read replace the latest edit under the same path", async () => {
  let finish!: () => void;
  const reading = new Promise<void>((resolve) => {
    finish = resolve;
  });
  await show(partial, async () => {
    await reading;
    return { oldFile, newFile };
  });
  await show(parseDiffFromFile(oldFile, notebook("b = 4", "another output")));
  await act(async () => finish());
  expect(lines()[1]).toContain("b = 4");
  expect(lines()[1]).not.toContain("b = 3");
});

it("compares cells when the turn's patch leaves out a new indentation", async () => {
  const indent = (spaces: number, line: string) =>
    JSON.stringify(
      {
        cells: Array.from({ length: 12 }, (_, i) => ({
          cell_type: "code",
          source: [i === 10 ? line : `x_${i} = ${i}\n`],
        })),
      },
      null,
      spaces,
    ) + "\n";
  const oldText = indent(1, "x_10 = 10\n");
  const newText = indent(2, "x_10 = 999\n");
  const oldLines = oldText.trimEnd().split("\n");
  const newLines = newText.trimEnd().split("\n");
  // Simulate default getTurnDiff (`git diff --ignore-all-space`): unchanged context lines keep
  // old indentation while the changed line differs.
  const editLine = oldLines.findIndex((line) => line.includes("x_10 = 10"));
  const ignoredPartial = parsePatchFiles(
    [
      "--- a/example.ipynb",
      "+++ b/example.ipynb",
      `@@ -${editLine - 1},5 +${editLine - 1},5 @@`,
      ` ${oldLines[editLine - 2]}`,
      ` ${oldLines[editLine - 1]}`,
      `-${oldLines[editLine]}`,
      `+${newLines[editLine]}`,
      ` ${oldLines[editLine + 1]}`,
      ` ${oldLines[editLine + 2]}`,
      "",
    ].join("\n"),
  )[0]!.files[0]!;
  // Full-context notebook response uses ignoreWhitespace: false.
  const fullPatch = [
    "--- a/example.ipynb",
    "+++ b/example.ipynb",
    `@@ -1,${oldLines.length} +1,${newLines.length} @@`,
    ...oldLines.flatMap((line, i) =>
      line === newLines[i] ? [` ${line}`] : [`-${line}`, `+${newLines[i]}`],
    ),
    "",
  ].join("\n");
  const compared = await notebookDiff(
    ignoredPartial,
    turnNotebookLoader(async () => fullPatch),
  );
  expect(compared).not.toBeNull();
  expect(compared?.additionLines.join("")).toContain("x_10 = 999");
});

it("shows a big rewritten notebook as its patch instead of freezing the window", async () => {
  const notebook = (cells: number, tag: string) =>
    JSON.stringify({
      cells: Array.from({ length: cells }, (_, cell) => ({
        cell_type: "code",
        source: Array.from({ length: 5 }, (_, line) => `${tag}_${cell}_${line} = 1\n`),
      })),
    });
  const compare = (oldText: string, newText: string) =>
    notebookDiff(
      parsePatchFiles(
        `--- a/example.ipynb\n+++ b/example.ipynb\n@@ -1 +1 @@\n-${oldText}\n+${newText}\n`,
      )[0]!.files[0]!,
    );
  expect(await compare(notebook(1_000, "old"), notebook(1_000, "new"))).toBeNull();
  // A long notebook with a few edits still compares by cells.
  const long = notebook(1_000, "old");
  expect(await compare(long, long.replace("old_500_2 = 1", "old_500_2 = 2"))).not.toBeNull();
});

it("does not keep an edit made outside the patch while reading the notebook", async () => {
  let finish!: () => void;
  const reading = new Promise<void>((resolve) => {
    finish = resolve;
  });
  // The displayed patch has the code cell. Another cell changes while its files are read.
  await show(partial, async () => {
    await reading;
    return {
      oldFile,
      newFile: { ...newFile, contents: newFile.contents.replace("# Summary", "# Temporary edit") },
    };
  });
  await act(async () => finish());
  // That edit was reverted by the next refresh, so the patch is the same.
  await show(structuredClone(partial), async () => ({ oldFile, newFile }));
  expect(lines()[1]).not.toContain("Temporary edit");
  expect(lines()[1]).toContain("b = 3");
});
