import {
  readSharedSkillsCatalog,
  subscribeSharedSkillsCatalog,
} from "@t3tools/client-runtime/providerSkills";
import type { EnvironmentId, SharedSkillsList } from "@t3tools/contracts";
import { useEffect, useRef, useSyncExternalStore } from "react";

import { whenIdle } from "../lib/idleWork";
import { serverEnvironment } from "./server";
import { useAtomCommand } from "./use-atom-command";

/** How long a list is taken as read. Every kept chat that comes back to the screen asks for it. */
const FRESH_MS = 10_000;
const readAt = new Map<EnvironmentId, number>();
// The timeline, composer and other panes can all ask before the first reply arrives.
const pending = new Map<EnvironmentId, Promise<boolean>>();

/**
 * Library skills for the composer. The page that lists them (`listed`) reads them at once, and again
 * when its window comes to the front: a change made in another window reaches only that one's cache.
 */
export function useSharedSkillsCatalog(
  environmentId: EnvironmentId | null,
  { listed = false }: { readonly listed?: boolean } = {},
): SharedSkillsList | null {
  const listSkills = useAtomCommand(serverEnvironment.sharedSkillsList, { reportFailure: false });
  const listRef = useRef(listSkills);
  useEffect(() => {
    listRef.current = listSkills;
  }, [listSkills]);

  const catalog = useSyncExternalStore(
    subscribeSharedSkillsCatalog,
    () => (environmentId === null ? null : readSharedSkillsCatalog(environmentId)),
    () => null,
  );

  useEffect(() => {
    if (environmentId === null) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // A failed read would leave skills "loading" for good; retry, slower each time.
    const attempt = (retryMs: number, again = false) => {
      const fresh =
        !again &&
        readSharedSkillsCatalog(environmentId) !== null &&
        Date.now() - (readAt.get(environmentId) ?? 0) < FRESH_MS;
      if (cancelled || fresh) return;
      let read = pending.get(environmentId);
      if (!read) {
        const startedAt = Date.now();
        read = listRef.current({ environmentId, input: {} }).then((result) => {
          pending.delete(environmentId);
          if (result._tag !== "Success") return false;
          readAt.set(environmentId, startedAt);
          return true;
        });
        pending.set(environmentId, read);
      }
      void read.then((success) => {
        if (cancelled || success) return;
        clearTimeout(timer);
        timer = setTimeout(() => attempt(Math.min(retryMs * 2, 60_000), again), retryMs);
      });
    };
    // A reply already on the way can predate a change in another window. Coalesce focus
    // events during that read, then ask once for what is in the library now.
    let refreshing = false;
    const reread = async () => {
      if (refreshing) return;
      refreshing = true;
      await pending.get(environmentId);
      refreshing = false;
      clearTimeout(timer);
      attempt(2_000, true);
    };
    if (listed) {
      void reread();
      window.addEventListener("focus", reread);
    } else {
      // Opening a chat comes first; its skills are usually the ones already here.
      whenIdle(() => attempt(2_000));
    }
    return () => {
      cancelled = true;
      clearTimeout(timer);
      window.removeEventListener("focus", reread);
    };
  }, [environmentId, listed]);

  return catalog;
}
