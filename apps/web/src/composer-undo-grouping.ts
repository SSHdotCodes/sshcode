import { closeHistory, isHistoryTransaction } from "@tiptap/pm/history";
import type { Selection, Transaction } from "@tiptap/pm/state";
import { ReplaceStep } from "@tiptap/pm/transform";

/**
 * Undo grouping matching the Lexical composer it replaced.
 *
 * ProseMirror's history only starts a new undo step after a pause or when an
 * edit is not next to the last one, so typing, backspacing and typing again
 * without pausing is one step, and a store rewrite of the whole document
 * (autocomplete inserting a chip, list continuation) makes every later edit
 * "adjacent" and joins it. Lexical instead started a new step whenever the
 * kind of change switched, and after one second without changes.
 */
export const COMPOSER_UNDO_GROUP_DELAY = 1000;

type ChangeKind = "insert" | "delete" | "other";
export type ComposerChangeKind = ChangeKind | { readonly composition: number };

/**
 * Tags a transaction as a paste or cut, so it becomes its own undo step.
 * ProseMirror tags these itself only on its built-in clipboard paths; the
 * composer's `handlePaste` and cut handler replace those paths, so each of
 * their dispatches must call this, or the change merges with the typing or
 * deleting around it.
 */
export function markAsClipboardEdit(tr: Transaction, event: "paste" | "cut"): Transaction {
  return tr.setMeta("uiEvent", event);
}

function changeKindOf(tr: Transaction): ChangeKind | null {
  if (!tr.docChanged) return null;
  const uiEvent = tr.getMeta("uiEvent");
  if (uiEvent === "paste" || uiEvent === "drop" || uiEvent === "cut") return "other";
  // IME input replaces its own range on each keystroke; it is still typing.
  if (tr.getMeta("composition") != null) return "insert";
  let kind: ChangeKind | null = null;
  for (const step of tr.steps) {
    if (!(step instanceof ReplaceStep)) return "other";
    const inserts = step.slice.size > 0;
    const deletes = step.to > step.from;
    const stepKind = inserts && !deletes ? "insert" : deletes && !inserts ? "delete" : "other";
    if (kind !== null && kind !== stepKind) return "other";
    kind = stepKind;
  }
  return kind;
}

/** The first letter typed over a selection, which takes the selected text away with it. */
function typesOverSelection(tr: Transaction, selection: Selection): boolean {
  const step = tr.steps[0];
  if (tr.steps.length !== 1 || !(step instanceof ReplaceStep)) return false;
  const typed = step.slice.content.textBetween(0, step.slice.content.size);
  return (
    step.to > step.from &&
    step.from >= selection.from &&
    step.to <= selection.to &&
    Array.from(typed).length === 1
  );
}

/**
 * Closes the current undo step before `tr` when its kind of change differs
 * from the last one, or when it is a one-off change such as a paste or a
 * store rewrite, and returns the kind to remember for the next transaction.
 * Undo and redo themselves count as one-off, so typing after them starts a
 * fresh step. Typing over a selection is one step with the letters after it, so one undo
 * brings the selected text back. Must run before the transaction is applied, with the
 * selection it is applied to.
 */
export function groupUndoByChangeKind(
  tr: Transaction,
  previous: ComposerChangeKind | null,
  selection: Selection,
): ComposerChangeKind | null {
  if (isHistoryTransaction(tr)) return "other";
  const kind = changeKindOf(tr);
  if (kind === null) return previous;
  // A pair put around selected words writes twice, and typing before it is not part of that.
  if (
    kind === "insert" &&
    tr.steps.length > 1 &&
    !selection.empty &&
    tr.getMeta("composition") == null
  ) {
    closeHistory(tr);
    return "other";
  }
  const composition: number | undefined = tr.getMeta("composition");
  if (previous && typeof previous === "object") {
    // Some input methods leave every interim revision selected. Only the first
    // replacement in this composition took away the user's original selection.
    if (kind === "insert" && previous.composition === composition) return previous;
    previous = "insert";
  }
  if (kind === "insert" && composition != null) {
    if (!selection.empty || (previous !== null && previous !== kind)) closeHistory(tr);
    return { composition };
  }
  if (
    !selection.empty &&
    !tr.getMeta("uiEvent") &&
    kind === "other" &&
    typesOverSelection(tr, selection)
  ) {
    closeHistory(tr);
    return "insert";
  }
  if (previous !== null && (kind !== previous || kind === "other")) closeHistory(tr);
  return kind;
}
