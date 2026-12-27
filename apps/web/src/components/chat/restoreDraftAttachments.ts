import { PROVIDER_SEND_TURN_MAX_ATTACHMENTS } from "@t3tools/contracts";

import {
  type ComposerFileAttachment,
  type ComposerImageAttachment,
  type ComposerThreadTarget,
  useComposerDraftStore,
} from "../../composerDraftStore";
import { fileContextReference, imageContextReference } from "../../lib/composerContextRecords";
import { removeInlineContextReference } from "../../lib/composerContextReferences";
import { toastManager } from "../ui/toast";

/**
 * Returns attachments to a draft. Any past the per-message limit lose their inline chips and are
 * named in a warning toast. Returns the draft's resulting prompt.
 */
export function restoreDraftAttachments(
  target: ComposerThreadTarget,
  images: ComposerImageAttachment[],
  files: ComposerFileAttachment[],
  options?: { allowDuplicates?: boolean },
): string {
  const store = useComposerDraftStore.getState();
  const dropped: Array<{ readonly name: string; readonly contextId: string }> = [];
  store.addImages(target, images, {
    ...(options?.allowDuplicates === undefined ? {} : { allowDuplicates: options.allowDuplicates }),
    onCapacityExceeded: (image) =>
      dropped.push({ name: image.name, contextId: imageContextReference(image).contextId }),
  });
  store.addFiles(target, files, {
    ...(options?.allowDuplicates === undefined ? {} : { allowDuplicates: options.allowDuplicates }),
    onCapacityExceeded: (file) =>
      dropped.push({ name: file.name, contextId: fileContextReference(file).contextId }),
  });
  const prompt = store.getComposerDraft(target)?.prompt ?? "";
  if (dropped.length === 0) return prompt;
  const chipFreePrompt = removeInlineContextReference(
    prompt,
    new Set(dropped.map(({ contextId }) => contextId)),
  ).prompt;
  if (chipFreePrompt !== prompt) store.setPrompt(target, chipFreePrompt);
  const names = dropped.map(({ name }) => name).join(", ");
  // Not scoped to one route: a side chat docked beside its parent is not the route's thread.
  toastManager.add({
    type: "warning",
    title: "Some attachments were not restored",
    description: `${names} could not be restored: the composer is at its ${PROVIDER_SEND_TURN_MAX_ATTACHMENTS}-attachment limit.`,
  });
  return chipFreePrompt;
}
