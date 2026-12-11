import { useAtomValue } from "@effect/atom-react";
import type { ThreadId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { type SetStateAction, useCallback, useEffect, useRef } from "react";

import { appAtomRegistry } from "../../rpc/atomRegistry";
import type { ChatMessage } from "../../types";
import { revokeUserMessagePreviewUrls } from "../ChatView.logic";
import type { SendInFlightRef } from "./sendInFlight";

export type OptimisticUserMessage = ChatMessage & { readonly acknowledged?: boolean };

const optimisticUserMessagesAtom = Atom.family((_routeThreadKey: string) =>
  Atom.make<Array<OptimisticUserMessage>>([]).pipe(Atom.keepAlive),
);

/**
 * Messages a chat sent that the server has not shown yet. They belong to the chat, not the
 * view: a send outlives the view that started it, which can be hidden (a kept chat) or
 * unmounted (once enough other chats are opened) before the send settles. A view shown
 * again keeps them. A new view drops them unless a send is still in flight, since otherwise
 * the server's copy or the restored draft has taken their place. The setter always writes
 * to the chat it was made for, even after this view moved on or unmounted.
 */
export function useOptimisticUserMessages(input: {
  readonly routeThreadKey: string;
  readonly threadId: ThreadId;
  readonly sendInFlight: SendInFlightRef;
}) {
  const { routeThreadKey, threadId, sendInFlight } = input;
  const messages = useAtomValue(optimisticUserMessagesAtom(routeThreadKey));
  const setMessages = useCallback(
    (update: SetStateAction<Array<OptimisticUserMessage>>) =>
      appAtomRegistry.update(optimisticUserMessagesAtom(routeThreadKey), (current) =>
        typeof update === "function" ? update(current) : update,
      ),
    [routeThreadKey],
  );
  // A kept view shown again re-runs its effects with its state intact; only a view new to
  // this thread prunes.
  const shownThreadIdRef = useRef<ThreadId | null>(null);
  useEffect(() => {
    if (shownThreadIdRef.current === threadId) return;
    shownThreadIdRef.current = threadId;
    if (sendInFlight.current !== null) return;
    setMessages((existing) => {
      for (const message of existing) revokeUserMessagePreviewUrls(message);
      return existing.length === 0 ? existing : [];
    });
  }, [sendInFlight, setMessages, threadId]);
  return [messages, setMessages] as const;
}
