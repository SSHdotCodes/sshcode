import { pseudoOriginTarget } from "@t3tools/shared/e2e/client/pseudoOrigin";

export function requireNativePresentationUri(uri: string, encrypted: boolean): string {
  if (pseudoOriginTarget(uri) !== null || (encrypted && !uri.startsWith("file:///"))) {
    throw new Error("The encrypted preview requires a local file.");
  }
  return uri;
}
