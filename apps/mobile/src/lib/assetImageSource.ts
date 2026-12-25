import type { AssetResource, EnvironmentId } from "@t3tools/contracts";
import type { ImageSource } from "expo-image";

/**
 * What a picture is cached under when its bytes can never change: an attachment once stored,
 * and a picture of a finished tool call, which is all the app shows. Files can change on disk.
 */
function fixedPictureKey(resource: AssetResource): string | null {
  switch (resource._tag) {
    case "attachment":
      return resource.attachmentId;
    case "tool-output-image":
      return JSON.stringify([resource.threadId, resource.itemId, resource.index]);
    default:
      return null;
  }
}

/**
 * expo-image source for a signed asset URL. Every mint signs a new URL, and a
 * reconnect mints again, so a URL-keyed cache misses each time and downloads
 * the whole picture again.
 */
export function assetImageSource(
  environmentId: EnvironmentId,
  resource: AssetResource,
  uri: string,
): ImageSource {
  const key = fixedPictureKey(resource);
  return key === null
    ? { uri }
    : { uri, cacheKey: `t3-${resource._tag}:${JSON.stringify([environmentId, key])}` };
}
