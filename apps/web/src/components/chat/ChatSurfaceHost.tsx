import { useAtomValue } from "@effect/atom-react";
import { useParams } from "@tanstack/react-router";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { Suspense, useEffect, useState } from "react";

import { readComposerDraftStore } from "../../composerDraftStore";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { resolveThreadRouteTarget, sameThreadRouteTarget } from "../../threadRoutes";
import { environmentThreadDetails, environmentThreadShells } from "../../state/threads";
import { KeptChatPane } from "./KeptChatPane";

type ChatModule = typeof import("./SplitChatSurface");
let loadedModule: ChatModule | null = null;

/** How long the first chat lets the sidebar's saved list go first. A new home has none. */
const LIST_FIRST_MS = 500;

/**
 * The chat view, a large chunk: an app that opens on another page starts without it.
 *
 * Not `lazy`: React renders what a lazy component held back in the background, and starts over
 * whenever anything else in the window changes. While the app starts, every message from the
 * server does that, so the open chat rendered about five times before it could appear. This
 * renders it once, in one piece, right after the list is on screen.
 */
function useChatModule(needed: boolean): ChatModule | null {
  const [chat, setChat] = useState(loadedModule);
  const [failure, setFailure] = useState<{ readonly cause: unknown } | null>(null);
  if (failure) throw failure.cause;
  const listShown = useAtomValue(environmentThreadShells.threadRefsAtom, hasEntries);
  const waiting = needed && chat === null;
  useEffect(() => {
    if (!waiting) return;
    let current = true;
    let frame = 0;
    const loading = import("./SplitChatSurface");
    // `show` reports a failure, if the chat is still wanted by then.
    loading.catch(() => {});
    const show = () => {
      loading.then(
        (module) => {
          if (!current) return;
          loadedModule = module;
          setChat(module);
        },
        (cause: unknown) => {
          if (current) setFailure({ cause });
        },
      );
    };
    // A task queued in the list's own frame runs once that frame is painted. No frame comes
    // while the window is hidden, so the timer stands in there too.
    if (listShown) frame = requestAnimationFrame(() => setTimeout(show));
    const timer = setTimeout(show, LIST_FIRST_MS);
    return () => {
      current = false;
      cancelAnimationFrame(frame);
      clearTimeout(timer);
    };
  }, [waiting, listShown]);
  return chat;
}

/** The chat view asks for the messages itself by then; until its first frame they must not go. */
const MESSAGES_HANDOVER_MS = 5_000;

/**
 * Reads the messages of the chat the app opens on while the chat view draws for the first time.
 * The view asks for them only after its own first frames and the connection's start, so the chat
 * was empty for a moment. Not sooner than the list's own frame: the list and the message box
 * would come later.
 */
function useEarlyMessages(threadRef: ScopedThreadRef | null): void {
  const listShown = useAtomValue(environmentThreadShells.threadRefsAtom, hasEntries);
  useEffect(() => {
    // A draft's id is only reserved here: its chat may not exist yet.
    if (threadRef === null || !listShown) return;
    if (readComposerDraftStore().getDraftThreadByRef(threadRef)) return;
    const frame = requestAnimationFrame(() =>
      setTimeout(() => {
        const release = appAtomRegistry.mount(environmentThreadDetails.stateAtom(threadRef));
        setTimeout(release, MESSAGES_HANDOVER_MS);
      }),
    );
    return () => cancelAnimationFrame(frame);
  }, [threadRef, listShown]);
}

const hasEntries = (list: ReadonlyArray<unknown>) => list.length > 0;

/**
 * The chat area, beside the route's own page. It belongs to the app shell and not to the
 * chat routes, so a visit to Settings, Usage or Overview only hides it: the chat, its split
 * view and the recently shown chats stay mounted, and coming back shows them at once.
 */
export function ChatSurfaceHost() {
  const routeTarget = useParams({
    strict: false,
    select: (params) => resolveThreadRouteTarget(params),
  });
  const [target, setTarget] = useState(routeTarget);
  const nextTarget =
    routeTarget === null || (target !== null && sameThreadRouteTarget(target, routeTarget))
      ? target
      : routeTarget;
  if (nextTarget !== target) setTarget(nextTarget);
  const chat = useChatModule(nextTarget !== null);
  useEarlyMessages(chat === null && nextTarget?.kind === "server" ? nextTarget.threadRef : null);
  if (nextTarget === null || chat === null) return null;
  return (
    <KeptChatPane hidden={routeTarget === null}>
      <Suspense fallback={null}>
        <chat.SplitChatSurface target={nextTarget} />
      </Suspense>
    </KeptChatPane>
  );
}
