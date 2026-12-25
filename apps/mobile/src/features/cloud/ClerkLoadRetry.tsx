import { useClerk } from "@clerk/expo";
import { useEffect } from "react";

import { subscribeNetworkRecovery } from "../../connection/network-recovery";

/** Doubles with each failure, for a network that blocks Clerk for good. */
const RETRY_AFTER_MS = 30_000;
const RETRY_AFTER_MAX_MS = 10 * 60_000;

/** The parts of Clerk's provider this needs. It has no public way to load a second time. */
interface ClerkLoader {
  readonly status: string;
  getEntryChunks: () => Promise<void>;
  on: (event: "status", handler: (status: string) => void, opt: { notify: boolean }) => void;
  off: (event: "status", handler: (status: string) => void) => void;
}

/**
 * Loads Clerk again when it could not be reached. It tries only once by itself, so an app opened
 * without internet had no T3 Connect until it was closed and opened again. Belongs inside its
 * provider.
 */
export function ClerkLoadRetry() {
  const clerk = useClerk() as unknown as ClerkLoader;
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let loading = false;
    let failures = 0;
    const load = () => {
      if (loading || clerk.status !== "error") return;
      clearTimeout(timer);
      loading = true;
      // Reports a failure as another "error" status.
      void clerk.getEntryChunks().finally(() => {
        loading = false;
      });
    };
    const onStatus = (status: string) => {
      clearTimeout(timer);
      if (status !== "error") return;
      timer = setTimeout(load, Math.min(RETRY_AFTER_MS * 2 ** failures++, RETRY_AFTER_MAX_MS));
    };
    clerk.on("status", onStatus, { notify: true });
    const unsubscribe = subscribeNetworkRecovery(() => {
      failures = 0;
      load();
    });
    return () => {
      clearTimeout(timer);
      clerk.off("status", onStatus);
      unsubscribe();
    };
  }, [clerk]);
  return null;
}
