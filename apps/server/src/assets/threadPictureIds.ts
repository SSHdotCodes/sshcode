import type { OrchestrationV2AppThread } from "@t3tools/contracts";

/** Both original message attachments and visual-only revisions use the existing asset cleanup worker. */
export function threadPictureAssetIds(
  thread: Pick<OrchestrationV2AppThread, "appearance" | "detectedPicture">,
): string[] {
  const picture = thread.appearance?.picture;
  return [
    ...(picture?.kind === "image" ? [picture.assetId] : []),
    ...(thread.detectedPicture ? [thread.detectedPicture.assetId] : []),
  ];
}
