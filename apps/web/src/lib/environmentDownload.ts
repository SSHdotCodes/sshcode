import { saveFileName } from "@t3tools/shared/saveFileName";

import { environmentFetch } from "./environmentFetch";

/** Save a Blob without navigating to an active document in the app's origin. */
export function downloadBlob(file: Blob, name: string): void {
  const url = URL.createObjectURL(file);
  try {
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = saveFileName(name);
    anchor.click();
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 30_000);
  }
}

/** Fully read an encrypted asset before giving its bytes to the browser's download UI. */
export async function downloadEnvironmentFile(source: string, name: string): Promise<void> {
  const response = await environmentFetch(source);
  if (!response.ok) throw new Error(`The file could not be loaded (HTTP ${response.status}).`);
  downloadBlob(await response.blob(), name);
}
