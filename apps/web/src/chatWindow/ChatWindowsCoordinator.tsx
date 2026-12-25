import { useRouter } from "@tanstack/react-router";
import { useEffect } from "react";

import { DraftId, useComposerDraftStore } from "../composerDraftStore";
import {
  isInAppPath,
  OPEN_PATH_EVENT,
  setOpenChatWindows,
  useChatWindowsStore,
} from "./chatWindows";
import { onWindowMessage, postToOtherWindows } from "./windowMessages";

/** How long a draft made in a chat window may take to reach this one. */
const DRAFT_WAIT_MS = 2_000;

/** Resolves once this window has the draft a chat window made for a new chat, or after a while. */
export function draftArrives(path: string): Promise<void> {
  const draftId = /^\/draft\/([^/?#]+)/.exec(path)?.[1];
  if (draftId === undefined) return Promise.resolve();
  const id = DraftId.make(decodeURIComponent(draftId));
  const has = () => useComposerDraftStore.getState().getDraftSession(id) !== null;
  if (has()) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      unsubscribe();
      resolve();
    };
    const timer = setTimeout(done, DRAFT_WAIT_MS);
    const unsubscribe = useComposerDraftStore.subscribe(() => has() && done());
  });
}

/**
 * The main window's side of chats in windows of their own: which are open, for the marks in the
 * chat list and for alerts, and the pages those windows ask this one to show.
 */
export function ChatWindowsCoordinator() {
  const router = useRouter();

  useEffect(() => {
    const bridge = window.desktopBridge?.chatWindows;
    if (bridge) {
      const unsubscribe = bridge.onChange(setOpenChatWindows);
      void bridge.list().then(setOpenChatWindows, () => undefined);
      return unsubscribe;
    }
    if (window.desktopBridge) return;
    const unsubscribe = onWindowMessage((message) => {
      if (message.type !== "chat-popup" && message.type !== "chat-popup-gone") return;
      const others = useChatWindowsStore
        .getState()
        .windows.filter((window) => window.name !== message.name);
      if (message.type === "chat-popup-gone") return setOpenChatWindows(others);
      const { name, environmentId, threadId, focused, place } = message;
      setOpenChatWindows([...others, { name, environmentId, threadId, focused, place }]);
    });
    postToOtherWindows({ type: "chat-popup-who" });
    return unsubscribe;
  }, []);

  useEffect(() => {
    const open = (path: string) => {
      void draftArrives(path).then(() => router.navigate({ href: path }));
    };
    if (window.desktopBridge) return window.desktopBridge.chatWindows?.onOpenPath(open);
    const onEvent = (event: Event) => {
      // Made in the popup, so it is no instance of this window's CustomEvent.
      const path: unknown = (event as Partial<CustomEvent>).detail;
      if (typeof path === "string" && isInAppPath(path)) open(path);
    };
    window.addEventListener(OPEN_PATH_EVENT, onEvent);
    return () => window.removeEventListener(OPEN_PATH_EVENT, onEvent);
  }, [router]);

  useEffect(
    () =>
      onWindowMessage((message) => {
        if (message.type !== "autocorrect-ask" && message.type !== "autocorrect-learn") return;
        void Promise.all([
          import("./sharedAutocorrect"),
          import("../components/composerAutocorrectLoader"),
        ]).then(([{ answerChatWindow }, { getComposerAutocorrector }]) =>
          answerChatWindow(message, getComposerAutocorrector),
        );
      }),
    [],
  );

  return null;
}
