import type { AssetResource } from "@t3tools/contracts";
import { pseudoOriginTarget } from "@t3tools/shared/e2e/client/pseudoOrigin";
import { useEffect, useEffectEvent, useState } from "react";

import {
  environmentFileIdentity,
  loadEnvironmentFile,
  peekEnvironmentFile,
  type FileProgress,
} from "./environmentFileCache";

/** Resolves a pseudo-origin media source to the file cache before a native consumer sees it. */
export function useEnvironmentFile(
  uri: string | null,
  resource?: AssetResource | null,
  onBytes?: FileProgress,
) {
  const report = useEffectEvent((written: number, total: number | undefined) =>
    onBytes?.(written, total),
  );
  const encryptedUri = uri !== null && pseudoOriginTarget(uri) !== null ? uri : null;
  const identity = encryptedUri === null ? undefined : environmentFileIdentity(resource);
  const cachedUri = encryptedUri === null ? null : peekEnvironmentFile(encryptedUri, identity);
  const [local, setLocal] = useState<{
    readonly source: string;
    readonly identity: string | undefined;
    readonly uri: string | null;
    readonly error: unknown;
  } | null>(null);
  useEffect(() => {
    if (encryptedUri === null || cachedUri !== null) return;
    const abort = new AbortController();
    void loadEnvironmentFile(encryptedUri, identity, {
      signal: abort.signal,
      onBytes: report,
    }).then(
      (uri) => {
        if (!abort.signal.aborted) setLocal({ source: encryptedUri, identity, uri, error: null });
      },
      (error: unknown) => {
        if (!abort.signal.aborted) setLocal({ source: encryptedUri, identity, uri: null, error });
      },
    );
    return () => abort.abort();
  }, [cachedUri, encryptedUri, identity]);
  if (encryptedUri === null) return { uri, error: null };
  if (cachedUri !== null) return { uri: cachedUri, error: null };
  if (local?.source !== encryptedUri || local.identity !== identity)
    return { uri: null, error: null };
  return local;
}
