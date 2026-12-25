import {
  composerTargetKey,
  type ComposerThreadTarget,
  useComposerDraftStore,
} from "../../composerDraftStore";
import {
  type ComposerContextReference,
  ensureInlineContextReferences,
} from "../../lib/composerContextReferences";

interface LateInsertion {
  target: ComposerThreadTarget;
  liveAttachmentTargetKey: string;
  livePrompt: string;
}

/**
 * The saved text of `target` when the composer no longer shows it, else null. Work that finishes
 * late can find the shared editor on another draft or question, or closed while the draft was
 * typed on elsewhere; writing the composer's own text then would undo that typing.
 */
function promptOutsideComposer(input: LateInsertion): string | null {
  const prompt = useComposerDraftStore.getState().getComposerDraft(input.target)?.prompt ?? "";
  return composerTargetKey(input.target) === input.liveAttachmentTargetKey &&
    prompt === input.livePrompt
    ? null
    : prompt;
}

/** Route references that finish preparing asynchronously to the draft that accepted them. */
export function insertAttachmentReferencesForDraft(
  input: LateInsertion & {
    references: ReadonlyArray<ComposerContextReference>;
    insertReferences: () => boolean;
  },
): boolean {
  const prompt = promptOutsideComposer(input);
  if (prompt === null) return input.insertReferences();
  useComposerDraftStore
    .getState()
    .setPrompt(input.target, ensureInlineContextReferences(prompt, input.references));
  return true;
}

/** Adds `text` at the end of the draft it was made for, like the references above. */
export function appendTextForDraft(
  input: LateInsertion & { text: string; insertText: () => boolean },
): boolean {
  const prompt = promptOutsideComposer(input);
  if (prompt === null) return input.insertText();
  const gap = prompt.length > 0 && !/\s$/.test(prompt) ? " " : "";
  useComposerDraftStore.getState().setPrompt(input.target, `${prompt}${gap}${input.text}`);
  return true;
}
