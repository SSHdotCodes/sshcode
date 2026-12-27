import type { ScopedThreadRef } from "@t3tools/contracts";
import {
  pendingThreadSearchJumpAtom,
  searchJumpTarget,
  type TimelineJumpTarget,
} from "@t3tools/client-runtime/state/thread-search";
import { useEffect, useSyncExternalStore } from "react";

import { appAtomRegistry } from "../../rpc/atomRegistry";

// Kept chats may reconnect effects without rendering. Check the selection
// immediately on resubscribe, even if no other message arrives in this chat.
const subscribe = (notify: () => void) =>
  appAtomRegistry.subscribe(pendingThreadSearchJumpAtom, notify, { immediate: true });
const current = () => appAtomRegistry.get(pendingThreadSearchJumpAtom);

export function useThreadSearchJump(
  thread: ScopedThreadRef | null,
  reveal: (target: TimelineJumpTarget) => void,
) {
  const pending = useSyncExternalStore(subscribe, current);
  useEffect(() => {
    if (
      !pending ||
      !thread ||
      pending.environmentId !== thread.environmentId ||
      pending.threadId !== thread.threadId
    )
      return;
    const item = searchJumpTarget(pending);
    if (item) reveal(item);
    if (current() === pending) appAtomRegistry.set(pendingThreadSearchJumpAtom, null);
  }, [pending, thread, reveal]);
}
