import type { EditHistoryEntry, TextDocument } from "@pierre/diffs/edit";

type Entries = ReadonlyArray<EditHistoryEntry<"file">>;

const MAX_KEPT_FILES = 20;
/** What Undo and Redo of each file knew when its editor went away, and the text they lead from. */
const histories = new Map<
  string,
  { readonly text: string; readonly undo: Entries; readonly redo: Entries }
>();

// The comments beside the text have changed since. The editor moves the ones there are now.
const withoutComments = ({
  lineAnnotationsBefore: _before,
  lineAnnotationsAfter: _after,
  ...entry
}: EditHistoryEntry<"file">) => entry;

/** Another tab or another chat takes the editor away. Without this, Undo would end there. */
export function keepEditHistory(key: string, document: TextDocument<"file">): void {
  histories.delete(key);
  if (!document.canUndo && !document.canRedo) return;
  const { undoStack, redoStack } = document.history;
  histories.set(key, {
    text: document.getText(),
    undo: undoStack.map(withoutComments),
    redo: redoStack.map(withoutComments),
  });
  if (histories.size > MAX_KEPT_FILES) histories.delete(histories.keys().next().value!);
}

/**
 * Gives a new editor the history of the one before it. Only for the same text, letter by letter:
 * after a change from elsewhere, Undo would tear the file or take back what an agent wrote.
 */
export function resumeEditHistory(key: string, document: TextDocument<"file">): void {
  const kept = histories.get(key);
  histories.delete(key);
  if (!kept || document.canUndo || document.canRedo || document.getText() !== kept.text) return;
  document.history.undoStack.push(...kept.undo);
  document.history.redoStack.push(...kept.redo);
}
