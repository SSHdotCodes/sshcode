import type { AssetResource, EnvironmentId } from "@t3tools/contracts";

import { useCallback } from "react";

import { type AssetUrlState, useAssetUrlState, useRefreshAssetUrl } from "./assets";
import { environmentFileIdentity, loadEnvironmentFile } from "../lib/environmentFileCache";
import { useEnvironmentFile } from "../lib/useEnvironmentFile";

/** Keeps signed URLs in the asset query and passes only the resolved file to native renderers. */
export function useMediaAssetUrlState(
  environmentId: EnvironmentId | null,
  resource: AssetResource | null,
): AssetUrlState {
  const state = useAssetUrlState(environmentId, resource);
  const file = useEnvironmentFile(state._tag === "Success" ? state.url : null, resource);
  if (state._tag !== "Success") return state;
  if (file.error !== null) return { _tag: "Failure", reason: "failed" };
  if (file.uri === null) return { _tag: "Loading" };
  return file.uri === state.url ? state : { ...state, url: file.uri };
}

export function useMediaAssetUrl(
  environmentId: EnvironmentId | null,
  resource: AssetResource | null,
): string | null {
  const state = useMediaAssetUrlState(environmentId, resource);
  return state._tag === "Success" ? state.url : null;
}

export function useRefreshMediaAssetUrl(
  environmentId: EnvironmentId | null,
  resource: AssetResource | null,
) {
  const refresh = useRefreshAssetUrl(environmentId, resource);
  return useCallback(
    async (signal?: AbortSignal) => {
      const uri = await refresh();
      return uri === null
        ? null
        : loadEnvironmentFile(uri, environmentFileIdentity(resource), { signal });
    },
    [refresh, resource],
  );
}
