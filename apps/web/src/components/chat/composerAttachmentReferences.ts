import { collectComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import {
  composerTargetKey,
  type ComposerThreadTarget,
  useComposerDraftStore,
} from "../../composerDraftStore";
import {
  type ComposerInlineReference,
  ensureInlineContextReferences,
  inlineContextReferenceReplacement,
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
    later?: ReadonlySet<string>;
    insertReferences: (before?: number) => boolean;
  },
): boolean {
  const prompt = promptOutsideComposer(input);
  // A controlled draft refresh can lose the editor bookmark. A later
  // attachment already in the text still marks where this batch belongs.
  const before = !input.later?.size
    ? undefined
    : collectComposerContextReferences(prompt ?? input.livePrompt).find((chip) =>
        input.later?.has(chip.contextId),
      )?.start;
  if (prompt === null) return input.insertReferences(before);
  if (before !== undefined) {
    const edit = inlineContextReferenceReplacement(
      prompt,
      { start: before, end: before },
      input.references,
    );
    useComposerDraftStore
      .getState()
      .setPrompt(input.target, prompt.slice(0, edit.start) + edit.text + prompt.slice(edit.end));
    return true;
  }
  const words = [prompt.trimEnd(), input.text?.trimEnd()].filter(Boolean).join("\n\n");
  useComposerDraftStore
    .getState()
    .setPrompt(
      input.target,
      ensureInlineContextReferences(input.text ? words : prompt, input.references),
    );
  return true;
}
