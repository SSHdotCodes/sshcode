import {
  composerTargetKey,
  type ComposerThreadTarget,
  useComposerDraftStore,
} from "../../composerDraftStore";
import {
  type ComposerInlineReference,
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
    references: ReadonlyArray<ComposerInlineReference>;
    /** Text pasted along with the files. */
    text?: string | undefined;
    insertReferences: () => boolean;
  },
): boolean {
  const prompt = promptOutsideComposer(input);
  if (prompt === null) return input.insertReferences();
  const words = [prompt.trimEnd(), input.text?.trimEnd()].filter(Boolean).join("\n\n");
  useComposerDraftStore
    .getState()
    .setPrompt(
      input.target,
      ensureInlineContextReferences(input.text ? words : prompt, input.references),
    );
  return true;
}
