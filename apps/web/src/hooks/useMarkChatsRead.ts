import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { chatIsUnread, isChatOnSettledShelf } from "@t3tools/client-runtime/state/chat-order";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { ScopedThreadRef } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { useCallback } from "react";

import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { threadEnvironment } from "../state/threads";
import { useAtomCommand } from "../state/use-atom-command";
import type { SidebarThreadSummary } from "../types";
import { useUiStateStore } from "../uiStateStore";

// Capture the reply when the menu opens. Reading up to the time of the click
// could also clear a new answer that came in behind the menu.
export function chatReadTargets(threads: readonly SidebarThreadSummary[], discord = false) {
  const now = Date.now();
  const canMarkUnread: ScopedThreadRef[] = [];
  const unread = threads.flatMap((thread) => {
    const latest = discord ? thread.source.latestVisibleMessage : null;
    const message = latest?.role === "assistant" ? DateTime.formatIso(latest.updatedAt) : null;
    const completed = thread.latestRun?.completedAt;
    const visitedAt =
      message && (!completed || Date.parse(message) > Date.parse(completed)) ? message : completed;
    const ref = scopeThreadRef(thread.environmentId, thread.id);
    const local = thread.lastVisitedAt === undefined;
    const previous =
      visitedAt && local
        ? useUiStateStore.getState().threadLastVisitedAtById[scopedThreadKey(ref)]
        : undefined;
    if (visitedAt && chatIsUnread(thread, previous, now, discord))
      return [{ ref, visitedAt, local }];
    if (!isChatOnSettledShelf(thread)) canMarkUnread.push(ref);
    return [];
  });
  return { unread, canMarkUnread };
}

export function useMarkChatsRead() {
  const visit = useAtomCommand(threadEnvironment.visit, { reportFailure: false });
  return useCallback(
    async (visits: ReturnType<typeof chatReadTargets>["unread"]) => {
      let firstError: unknown;
      for (const { ref, visitedAt, local } of visits) {
        if (local) {
          useUiStateStore.getState().markThreadVisited(scopedThreadKey(ref), visitedAt);
          continue;
        }
        const result = await visit({
          environmentId: ref.environmentId,
          input: { threadId: ref.threadId, visitedAt },
        });
        if (
          result._tag === "Failure" &&
          !isAtomCommandInterrupted(result) &&
          firstError === undefined
        ) {
          firstError = squashAtomCommandFailure(result);
        }
      }
      if (firstError !== undefined) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title:
              visits.length === 1 ? "Could not mark chat read" : "Could not mark all chats read",
            description: firstError instanceof Error ? firstError.message : "An error occurred.",
          }),
        );
      }
    },
    [visit],
  );
}
