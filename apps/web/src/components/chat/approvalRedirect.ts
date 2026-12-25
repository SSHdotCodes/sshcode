import type { ComposerThreadDraftState } from "../../composerDraftStore";

const fileIdentities = new WeakMap<File, number>();
let nextFileIdentity = 0;
function fileIdentity(file: File | null) {
  if (file === null) return null;
  let id = fileIdentities.get(file);
  if (id === undefined) {
    id = ++nextFileIdentity;
    fileIdentities.set(file, id);
  }
  return id;
}

/** Compare user-owned draft content while ignoring upload progress and other ambient settings. */
export function approvalRedirectDraftFingerprint(draft: ComposerThreadDraftState | null): string {
  return JSON.stringify({
    prompt: draft?.prompt ?? "",
    images:
      draft?.images.map((image) => [
        image.id,
        image.name,
        image.mimeType,
        image.sizeBytes,
        fileIdentity(image.file),
        image.source,
      ]) ?? [],
    files:
      draft?.files.map((file) => [
        file.id,
        file.name,
        file.mimeType,
        file.sizeBytes,
        fileIdentity(file.file),
        file.source,
      ]) ?? [],
    terminalContexts: draft?.terminalContexts ?? [],
    reviewComments: draft?.reviewComments ?? [],
    previewAnnotations: draft?.previewAnnotations ?? [],
    threadContexts: draft?.threadContexts ?? [],
  });
}
