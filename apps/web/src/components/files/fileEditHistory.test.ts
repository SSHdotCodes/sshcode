import { TextDocument } from "@pierre/diffs/edit";
import { expect, it } from "vite-plus/test";

import { keepEditHistory, resumeEditHistory } from "./fileEditHistory";

const open = (text: string) => new TextDocument<"file">("notes.md", text, "markdown");
const erase = (document: TextDocument<"file">, line: number) =>
  document.applyEdits(
    [
      {
        range: { start: { line, character: 0 }, end: { line: line + 1, character: 0 } },
        newText: "",
      },
    ],
    true,
  );

it("undoes and redoes what was done before another tab was open", () => {
  const before = open("one\ntwo\nthree\n");
  erase(before, 2);
  erase(before, 0);
  before.undo();
  keepEditHistory("notes", before);

  const after = open("one\ntwo\n");
  resumeEditHistory("notes", after);
  after.undo();
  expect(after.getText()).toBe("one\ntwo\nthree\n");
  after.redo();
  after.redo();
  expect(after.getText()).toBe("two\n");
  keepEditHistory("notes", after);
  // Another file has its own.
  const other = open("two\n");
  resumeEditHistory("other", other);
  expect(other.canUndo).toBe(false);
});

it("starts over when the file was changed from elsewhere meanwhile", () => {
  const before = open("one\ntwo\n");
  erase(before, 0);
  keepEditHistory("notes", before);
  const changed = open("two!\n");
  resumeEditHistory("notes", changed);
  expect(changed.canUndo).toBe(false);
  // Also when the file reads as before again later.
  const later = open("two\n");
  resumeEditHistory("notes", later);
  expect(later.canUndo).toBe(false);
});
