import { DownloadIcon, ExternalLinkIcon } from "lucide-react";

import { downloadEnvironmentFile } from "~/lib/environmentDownload";
import { isEncryptedEnvironmentUrl } from "~/lib/environmentFetch";
import { resolveExternalWebLinkHost } from "../chat/externalLinkContextMenu";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { resolveProtocolRelativeMediaUrl } from "./mediaContent";

/** Navigates directly so the browser handles video playback and downloads, without fetching bytes. */
export function OpenMediaLink(props: {
  readonly originalUrl?: string | undefined;
  readonly src?: string | null | undefined;
  readonly fileName?: string | undefined;
  readonly className?: string | undefined;
}) {
  const originalUrl =
    resolveExternalWebLinkHost(props.originalUrl) !== null ? props.originalUrl : undefined;
  const source = originalUrl ?? props.src;
  if (!source) return null;
  const url = resolveProtocolRelativeMediaUrl(source);
  if (isEncryptedEnvironmentUrl(url)) {
    return (
      <Button
        size="sm"
        variant="secondary"
        className={props.className}
        onClick={() => {
          void downloadEnvironmentFile(url, props.fileName || "media").catch((error: unknown) => {
            toastManager.add({
              type: "error",
              title: "Could not download media",
              description: error instanceof Error ? error.message : undefined,
            });
          });
        }}
      >
        <DownloadIcon /> Download media
      </Button>
    );
  }
  let isBlob = false;
  try {
    const protocol = new URL(url).protocol;
    if (protocol !== "http:" && protocol !== "https:" && protocol !== "blob:") return null;
    isBlob = protocol === "blob:";
  } catch {
    return null;
  }
  return (
    <Button
      size="sm"
      variant="secondary"
      className={props.className}
      render={
        <a
          href={url}
          target={isBlob ? undefined : "_blank"}
          download={isBlob ? props.fileName || true : undefined}
          rel="noopener noreferrer"
        />
      }
    >
      {isBlob ? <DownloadIcon /> : <ExternalLinkIcon />}
      {originalUrl ? "Open original" : isBlob ? "Download video" : "Open in browser"}
    </Button>
  );
}
