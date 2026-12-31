import * as Effect from "effect/Effect";

import * as VcsStatusBroadcaster from "../vcs/VcsStatusBroadcaster.ts";

/**
 * Reads a folder's status again once Git work in it ended, however it ended. A refused action
 * changes things too: the commit is made although its push is refused, a pull fetches before it
 * stops, a branch is switched although the hook after it fails. Windows would go on offering what
 * was right before. Nobody waits for it.
 */
export const refreshAfterGitWork = Effect.fnUntraced(function* <A, E, R>(
  cwd: string,
  work: Effect.Effect<A, E, R>,
) {
  const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
  return yield* work.pipe(
    Effect.ensuring(
      broadcaster
        .refreshStatus(cwd)
        .pipe(Effect.ignoreCause({ log: true }), Effect.forkDetach, Effect.asVoid),
    ),
  );
});
