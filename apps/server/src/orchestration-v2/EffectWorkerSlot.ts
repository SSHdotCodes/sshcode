import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

/**
 * The effect worker slot running the current effect. An effect that has to wait on
 * something unbounded, such as a busy model slot queue, calls `release` so the
 * slot takes other chats' work meanwhile; the effect itself runs on and settles
 * whenever it ends, as after the worker's 30 s slot wait.
 */
export const EffectWorkerSlot = Context.Reference<{ readonly release: Effect.Effect<void> }>(
  "t3/orchestration-v2/EffectWorkerSlot",
  { defaultValue: () => ({ release: Effect.void }) },
);
