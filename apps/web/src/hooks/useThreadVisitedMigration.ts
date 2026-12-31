import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { useEffect } from "react";

import { useThreadShells } from "../state/entities";
import { threadEnvironment } from "../state/threads";
import { useAtomCommand } from "../state/use-atom-command";
import { useUiStateStore } from "../uiStateStore";

// Only pending and failed imports need a guard across renders and remounts.
const attemptedImports = new Set<string>();
// An unchanged row was already looked at, and nearly every row is unchanged in each update.
const consideredThreads = new WeakSet<object>();

/**
 * One-way migration of the browser-local visited watermarks into servers with
 * visited tracking. Before tracking existed, "Done" lived in this browser's
 * localStorage; pushing those watermarks up seeds the server value so other
 * devices see the same read state. The server never rewinds a newer visit, so
 * this cannot clobber progress made elsewhere.
 */
export function useThreadVisitedMigration(): void {
  const threads = useThreadShells();
  const visitThreadMutation = useAtomCommand(threadEnvironment.visit, { reportFailure: false });
  useEffect(() => {
    for (const thread of threads) {
      if (consideredThreads.has(thread)) continue;
      consideredThreads.add(thread);
      // Field absent → the environment's server has no visited tracking; keep
      // the local value in play and reconsider if the server upgrades.
      if (thread.lastVisitedAt === undefined) continue;
      const threadKey = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
      const local = useUiStateStore.getState().threadLastVisitedAtById[threadKey];
      if (!local || attemptedImports.has(threadKey)) continue;
      // If the server already has a watermark (including a mark-unread rewind
      // from another device), it is authoritative; drop the stale browser copy
      // instead of pushing it back over the server's state.
      if (thread.lastVisitedAt !== null) {
        useUiStateStore.getState().clearThreadVisited(threadKey);
        continue;
      }
      const localMs = Date.parse(local);
      if (!Number.isFinite(localMs)) {
        useUiStateStore.getState().clearThreadVisited(threadKey);
        continue;
      }
      // A failed visit keeps the local copy and waits for the next page load. Its rollback
      // changes `threads`, so retrying from here would loop while a computer is offline.
      attemptedImports.add(threadKey);
      void visitThreadMutation({
        environmentId: thread.environmentId,
        input: { threadId: thread.id, visitedAt: local },
      }).then((result) => {
        if (result._tag !== "Success") return;
        attemptedImports.delete(threadKey);
        const store = useUiStateStore.getState();
        if (store.threadLastVisitedAtById[threadKey] === local) store.clearThreadVisited(threadKey);
      });
    }
  }, [threads, visitThreadMutation]);
}
