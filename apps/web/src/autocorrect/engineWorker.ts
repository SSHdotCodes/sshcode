import type { AutocorrectHostEvent } from "@t3tools/shared/autocorrect";

import { startAutocorrectHost } from "./hostBridge.ts";
import { createAutocorrectLoader } from "./index.ts";

/**
 * Runs the whole corrector away from the window, over the phone's messages. Its word index is about
 * a million short strings: a third of a second to build, and 30 MB for every garbage collection to
 * walk. See remoteCorrector.ts for the other end.
 */

/**
 * The loaded model holds about 700 MB, most of what a window uses. A window that opens has none
 * until somebody types in it: loading takes about a second.
 */
const MODEL_REST_AFTER_MS = 10 * 60_000;

const scope = globalThis as unknown as {
  postMessage(message: AutocorrectHostEvent): void;
  addEventListener(type: "message", listener: (event: MessageEvent<unknown>) => void): void;
};

startAutocorrectHost(
  {
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- DedicatedWorkerGlobalScope.postMessage does not accept a targetOrigin string.
    post: (message) => scope.postMessage(message),
    listen: (handler) => scope.addEventListener("message", (event) => handler(event.data)),
  },
  createAutocorrectLoader({ startWithTyping: true, restAfterMs: MODEL_REST_AFTER_MS })
    .getAutocorrectEngine,
);
