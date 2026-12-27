import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as TerminalManager from "../terminal/Manager.ts";
import * as VcsStatusBroadcaster from "./VcsStatusBroadcaster.ts";

/**
 * A command typed in a chat's terminal can change files or the branch without a turn, an action
 * or a window coming to the front, so its end refreshes the changes every client shows.
 */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const terminals = yield* TerminalManager.TerminalManager;
    const vcsStatus = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
    if (terminals.subscribeCommandEnd === undefined) return;
    const unsubscribe = yield* terminals.subscribeCommandEnd((cwd) =>
      vcsStatus.refreshLocalStatusIfLoaded(cwd).pipe(
        Effect.catch((error) =>
          Effect.logDebug("changes were not refreshed after a terminal command", {
            cwd,
            detail: error.message,
          }),
        ),
        Effect.asVoid,
      ),
    );
    yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
  }),
);
