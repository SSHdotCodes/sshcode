import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadState } from "@t3tools/client-runtime/state/threads";
import { createFileRoute } from "@tanstack/react-router";
import * as Option from "effect/Option";

import { pendingOpeningImages, stopPreparingChat } from "../components/chat/chatIntent";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentThreadDetails, environmentThreadShells } from "../state/threads";
import { resolveThreadRouteRef } from "../threadRoutes";

declare module "@tanstack/react-router" {
  interface HistoryState {
    afterSettle?: boolean;
  }
}

function ready(state: EnvironmentThreadState) {
  return (
    state.status === "live" ||
    state.status === "deleted" ||
    Option.isSome(state.data) ||
    Option.isSome(state.error)
  );
}

// Keep the whole previous route until the first screen arrives. On a slow connection
// let the chat's normal loading, recovery and retry UI take over after a short head start.
export const Route = createFileRoute("/_chat/$environmentId/$threadId")({
  beforeLoad: ({ params, preload, abortController, location }) => {
    // The old chat has already left the list. Let the new view load in place.
    if (preload || abortController.signal.aborted || location.state.afterSettle) return;
    const ref = resolveThreadRouteRef(params);
    // Startup lets the sidebar paint first. Draft ids are reserved until their chat exists.
    if (!ref || !appAtomRegistry.get(environmentThreadShells.threadShellAtom(ref))) return;
    const atom = environmentThreadDetails.stateAtom(ref);
    const key = scopedThreadKey(ref);
    if (ready(appAtomRegistry.get(atom))) return pendingOpeningImages(key);
    return new Promise<void>((resolve) => {
      const { signal } = abortController;
      const images = new AbortController();
      let done = false;
      const release = () => {
        unsubscribe();
        images.abort();
      };
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        signal.removeEventListener("abort", finish);
        // The view subscribes in the next commit. Don't tear down the stream in between.
        if (signal.aborted) release();
        else setTimeout(release, 250);
        resolve();
      };
      const timer = setTimeout(finish, 50);
      // Load the image reader alongside the transcript so it can use the same 50 ms.
      const reader = import("../components/chat/chatOpeningImages").catch(() => undefined);
      let preparing = false;
      const unsubscribe = appAtomRegistry.subscribe(atom, (state) => {
        if (done || preparing || !ready(state)) return;
        if (Option.isNone(state.data)) return finish();
        const projection = state.data.value;
        preparing = true;
        void reader
          .then((module) =>
            done ? undefined : module?.prepareChatImages(ref, projection, images.signal),
          )
          .then(finish, finish);
      });
      // Take over after subscribing. Dropping the last reader would restart the request.
      stopPreparingChat(key);
      signal.addEventListener("abort", finish, { once: true });
    });
  },
});
