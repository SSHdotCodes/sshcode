import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

/**
 * When somebody last said that they stop this server to start it again (`POST
 * /local/planned-restart`). Any other stop ends the commands of its agents, as it always did.
 */
export const PlannedRestart = Context.Reference<{ announcedAt: number | undefined }>(
  "t3/orchestration-v2/PlannedRestart",
  { defaultValue: () => ({ announcedAt: undefined }) },
);

export const announcePlannedRestart = Effect.gen(function* () {
  const planned = yield* PlannedRestart;
  planned.announcedAt = yield* Clock.currentTimeMillis;
});
