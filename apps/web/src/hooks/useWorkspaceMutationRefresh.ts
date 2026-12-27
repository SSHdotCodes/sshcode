import { useEffect, useRef } from "react";

export function workspaceMutationRefreshToken(
  resourceKey: string,
  mutationId: string | null,
): string | null {
  return mutationId === null ? null : `${resourceKey}\u0000${mutationId}`;
}

/**
 * Refreshes once per mutation and resource. Disabled mutations stay pending,
 * which lets an editable file catch up after its local save finishes.
 *
 * `firstLoad` says that nothing of the resource is there yet and its first read is under way.
 * That read began after the mutation the resource opened with, so it needs no second one; a
 * mutation that arrives during it still refreshes.
 *
 * `busy` says that a read is under way that is worth its answer: mutations during it are one
 * refresh once it has answered. Without it each mutation starts the read over, and a slow one never
 * gets to its end while an agent works.
 */
export function useWorkspaceMutationRefresh(input: {
  readonly busy?: boolean;
  readonly enabled?: boolean;
  readonly firstLoad?: boolean;
  readonly mutationId: string | null;
  readonly refresh: () => void;
  readonly resourceKey: string;
}): void {
  const {
    busy = false,
    enabled = true,
    firstLoad = false,
    mutationId,
    refresh,
    resourceKey,
  } = input;
  const handledTokenRef = useRef<string | null>(null);
  const openedResourceRef = useRef<string | null>(null);

  useEffect(() => {
    if (!enabled) return;
    const opening = openedResourceRef.current !== resourceKey;
    openedResourceRef.current = resourceKey;
    const token = workspaceMutationRefreshToken(resourceKey, mutationId);
    if (token === handledTokenRef.current) return;
    // Starting clean needs no refresh. Returning to clean does: an open file
    // may have been restored or removed since the previous read.
    if (opening && (firstLoad || token === null)) {
      handledTokenRef.current = token;
      return;
    }
    if (busy) return;
    handledTokenRef.current = token;
    refresh();
  }, [busy, enabled, firstLoad, mutationId, refresh, resourceKey]);
}
