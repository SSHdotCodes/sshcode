import * as Effect from "effect/Effect";

import type * as VcsStatusBroadcaster from "./VcsStatusBroadcaster.ts";

/**
 * A file saved in the app's own editor changes the checkout without a turn, a command or a window
 * coming to the front, so the changes every client shows are read again soon after. The editor
 * saves with every pause in typing and a read takes about eight git commands, so the saves of two
 * seconds share one.
 */
export const makeRefreshAfterFileSave = (
  vcsStatus: Pick<VcsStatusBroadcaster.VcsStatusBroadcaster["Service"], "refreshLocalStatus">,
) => {
  const waiting = new Set<string>();
  return (cwd: string): Effect.Effect<void> =>
    Effect.suspend(() => {
      if (waiting.has(cwd)) return Effect.void;
      waiting.add(cwd);
      return Effect.sleep("2 seconds").pipe(
        Effect.andThen(Effect.sync(() => waiting.delete(cwd))),
        Effect.andThen(vcsStatus.refreshLocalStatus(cwd, { filesSaved: true })),
        Effect.catch((error) =>
          Effect.logDebug("changes were not refreshed after a file was saved", {
            cwd,
            detail: error.message,
          }),
        ),
        Effect.forkDetach,
        Effect.asVoid,
      );
    });
};
