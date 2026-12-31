import type { EnvironmentId, NoteId } from "@t3tools/contracts";
import { type ComposerThreadDraftState, useComposerDraftStore } from "../../composerDraftStore";
import { keptTextTarget } from "../../hooks/useKeptText";

type Piece = { id?: NoteId; text: string };

// An add can be answered by a retry or by the live list on another visit.
const pending = new Map<NoteId, EnvironmentId>();
// Multiple adds can return to the box. Editing it replaces the draft and ends this bookkeeping.
const restored = new WeakMap<ComposerThreadDraftState, readonly Piece[]>();

function showIdeas(environmentId: EnvironmentId, pieces: readonly Piece[]) {
  const store = useComposerDraftStore.getState();
  const box = keptTextTarget(`note:${environmentId}`);
  // A newline would vanish in the single-line add field.
  store.setPrompt(box, pieces.map((piece) => piece.text).join(" "));
  const draft = store.getComposerDraft(box);
  if (draft && pieces.some((piece) => piece.id)) restored.set(draft, pieces);
}

export function beginIdea(environmentId: EnvironmentId, id: NoteId, text: string) {
  pending.set(id, environmentId);
  return () => {
    if (!pending.delete(id)) return;
    const draft = useComposerDraftStore
      .getState()
      .getComposerDraft(keptTextTarget(`note:${environmentId}`));
    const previous = draft ? (restored.get(draft) ?? [{ text: draft.prompt }]) : [];
    showIdeas(environmentId, [{ id, text }, ...previous]);
  };
}

export function confirmIdeas(environmentId: EnvironmentId, ids: ReadonlySet<string>) {
  for (const [id, computer] of pending)
    if (computer === environmentId && ids.has(id)) pending.delete(id);
  const store = useComposerDraftStore.getState();
  const box = keptTextTarget(`note:${environmentId}`);
  const draft = store.getComposerDraft(box);
  const returned = draft && restored.get(draft);
  if (!returned) return;
  const keep = returned.filter((piece) => !piece.id || !ids.has(piece.id));
  if (keep.length !== returned.length) showIdeas(environmentId, keep);
}

export function forgetPendingIdeas(environmentId: EnvironmentId) {
  for (const [id, computer] of pending) if (computer === environmentId) pending.delete(id);
}
