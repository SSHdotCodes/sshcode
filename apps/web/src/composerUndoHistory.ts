import { closeHistory, history, redo, redoDepth, undo, undoDepth } from "@tiptap/pm/history";
import { EditorState, Selection } from "@tiptap/pm/state";
import { AttachmentStep } from "./components/composerAttachmentInsertion";

// Evicted chat views release their editors. Keep only serialized documents and
// selections, never a plugin, node view, editor schema or React closure.
const MAX_CHATS = 16;
const MAX_BYTES = 256 * 1024;
const MAX_EDITS = 32;
const histories = new Map<string, { past: string[]; present: string; future: string[] }>();
const encoder = new TextEncoder();
const historyOnly = [history()];

export function saveComposerHistory(key: string, state: EditorState) {
  histories.delete(key);
  // A draft loaded from storage may have a selection but no edits in this window.
  const keepSelection = !state.selection.eq(Selection.atEnd(state.doc));
  if (!keepSelection && !undoDepth(state) && !redoDepth(state)) return;

  let remaining = MAX_BYTES;
  const snapshot = (current: EditorState) => {
    if (current.doc.content.size > remaining) return null;
    const json = JSON.stringify(current.toJSON());
    remaining -= encoder.encode(json).byteLength;
    return remaining < 0 ? null : json;
  };
  const present = snapshot(state);
  if (!present) return;
  // Walk immutable states with only the history plugin, without dispatching
  // anything to the live editor. Preserve ProseMirror's actual edit groups.
  const current = state.reconfigure({ plugins: historyOnly });
  const read = (step: typeof undo, count: number) => {
    const edits: string[] = [];
    let cursor = current;
    let needsAttachments = false;
    while (
      edits.length < count &&
      step(cursor, (tr) => {
        needsAttachments = tr.steps.some((step) => step instanceof AttachmentStep);
        cursor = cursor.apply(tr);
      })
    ) {
      // A text snapshot cannot restore uploads owned by the evicted composer.
      if (needsAttachments) break;
      const json = snapshot(cursor);
      if (!json) break;
      edits.push(json);
    }
    return edits;
  };
  const past = read(undo, MAX_EDITS);
  const future = read(redo, MAX_EDITS - past.length);
  if (!keepSelection && !past.length && !future.length) return;
  if (histories.size >= MAX_CHATS) histories.delete(histories.keys().next().value!);
  histories.set(key, { past, present, future });
}

export function restoreComposerHistory(key: string, initial: EditorState): EditorState {
  const saved = histories.get(key);
  if (!saved) return initial;
  histories.delete(key);
  const decode = (json: string) =>
    EditorState.fromJSON({ schema: initial.schema, plugins: historyOnly }, JSON.parse(json));
  const present = decode(saved.present);
  // A send, sync or draft replacement while away invalidates both branches.
  if (!present.doc.eq(initial.doc)) return initial;

  const timeline = [...saved.past.toReversed(), saved.present, ...saved.future];
  let state = decode(timeline[0]!);
  for (const json of timeline.slice(1)) {
    const next = json === saved.present ? present : decode(json);
    const tr = closeHistory(state.tr.replaceWith(0, state.doc.content.size, next.doc.content));
    state = state.apply(tr.setSelection(Selection.fromJSON(tr.doc, next.selection.toJSON())));
  }
  for (let i = 0; i < saved.future.length; i++)
    undo(state, (tr) => {
      state = state.apply(tr);
    });
  // Replayed edits are timestamped now. Keep the next keystroke out of the last saved edit.
  return state.apply(closeHistory(state.tr)).reconfigure({ plugins: initial.plugins });
}
