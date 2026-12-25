import type { AssetResource, EnvironmentId } from "@t3tools/contracts";
import { useState } from "react";
import { useAssetUrlRefresh, useAssetUrlState } from "~/assets/assetUrls";
import { useWorkspaceMutationRefresh } from "~/hooks/useWorkspaceMutationRefresh";

export function useWorkspaceMedia(
  environmentId: EnvironmentId,
  resource: AssetResource,
  mutationId: string | null,
  refreshRevision = 0,
) {
  const asset = useAssetUrlState(environmentId, resource);
  const refresh = useAssetUrlRefresh(environmentId, resource);
  // Older hosts cannot distinguish changes to this file from unrelated commands.
  const fileRevision = asset._tag === "Success" ? asset.fileRevision : undefined;
  const version = fileRevision ?? mutationId;
  const [retry, setRetry] = useState<{ id: number; version?: string | null }>({
    id: refreshRevision,
  });
  useWorkspaceMutationRefresh({
    enabled: asset._tag !== "Failure" || asset.reason !== "missing-file-access",
    mutationId: refreshRevision ? JSON.stringify([mutationId, refreshRevision]) : mutationId,
    resourceKey: JSON.stringify([environmentId, resource]),
    refresh: () => {
      void refresh()
        .then(() => {
          // Retry even an unchanged image on explicit refresh, but only after
          // checking for edits so we don't download the previous version first.
          if (refreshRevision > retry.id) {
            setRetry((last) =>
              last.id >= refreshRevision ? last : { id: refreshRevision, version },
            );
          }
        })
        .catch(() => undefined);
    },
  });
  // Someone pressed "Try again": also a new address, as one that failed is not loaded again.
  const [attempt, setAttempt] = useState(0);
  const again = () =>
    void refresh()
      .catch(() => undefined)
      .then(() => setAttempt((last) => last + 1));
  const known = retry.version === version ? JSON.stringify([version, retry.id]) : version;
  const revision = attempt === 0 ? known : JSON.stringify([known, attempt]);
  const url = asset._tag === "Success" ? asset.url : null;
  const src =
    url === null || revision === null
      ? url
      : `${url}${url.includes("?") ? "&" : "?"}${fileRevision === undefined ? "workspace" : "file"}-revision=${encodeURIComponent(revision)}`;
  return { src, revision, failed: asset._tag === "Failure", refresh, again };
}
