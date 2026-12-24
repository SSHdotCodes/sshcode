import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

export interface ProviderTextDeltaUpdate {
  readonly turnId: string;
  readonly itemId: string;
  readonly text: string;
  readonly completed: boolean;
  readonly discarded?: true;
}

export interface ProviderTextDeltaCoalescer {
  readonly reset: (turnId: string, itemId: string) => Effect.Effect<void>;
  readonly append: (input: {
    readonly turnId: string;
    readonly itemId: string;
    readonly delta: string;
  }) => Effect.Effect<void>;
  readonly complete: (input: {
    readonly turnId: string;
    readonly itemId: string;
    readonly finalText?: string;
    readonly emitEmpty?: boolean;
  }) => Effect.Effect<string>;
  readonly flushTurn: (
    turnId: string,
    discardItem?: (itemId: string) => boolean,
  ) => Effect.Effect<void>;
}

interface BufferedProviderText {
  readonly turnId: string;
  readonly itemId: string;
  text: string;
  dirty: boolean;
}

function providerTextBufferKey(turnId: string, itemId: string): string {
  return `${turnId}\u0000${itemId}`;
}

export const makeProviderTextDeltaCoalescer = Effect.fn("makeProviderTextDeltaCoalescer")(
  function* (input: {
    readonly flushIntervalMs: number;
    readonly emit: (update: ProviderTextDeltaUpdate) => Effect.Effect<void>;
  }): Effect.fn.Return<ProviderTextDeltaCoalescer, never, Scope.Scope> {
    // Changed in place: `append` runs for every streamed word of every agent.
    const buffered = new Map<string, BufferedProviderText>();
    let flushScheduled = false;
    const flushLock = yield* Semaphore.make(1);
    // Whether `flushLock` is held, so an append that meets no flush can skip waiting for it.
    let flushing = false;
    const coalescerScope = yield* Effect.scope;

    const withFlushLock = <A>(effect: Effect.Effect<A>) =>
      flushLock.withPermit(
        Effect.suspend(() => {
          flushing = true;
          return effect;
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              flushing = false;
            }),
          ),
        ),
      );

    const drain = (options: {
      readonly turnId?: string;
      readonly completed: boolean;
      readonly onlyDirty: boolean;
      readonly releaseSchedule?: boolean;
      readonly discardItem?: (itemId: string) => boolean;
    }) =>
      withFlushLock(
        Effect.suspend(() => {
          const drained: Array<BufferedProviderText> = [];
          for (const message of buffered.values()) {
            if (options.turnId !== undefined && message.turnId !== options.turnId) continue;
            if (options.onlyDirty && !message.dirty) continue;
            drained.push(message);
          }
          const updates = drained.map((message): ProviderTextDeltaUpdate => {
            const discarded = options.discardItem?.(message.itemId) === true;
            return {
              turnId: message.turnId,
              itemId: message.itemId,
              text: discarded ? "" : message.text,
              completed: options.completed,
              ...(discarded ? { discarded: true as const } : {}),
            };
          });
          const emitUpdates =
            updates.length === 1
              ? input.emit(updates[0]!)
              : Effect.forEach(updates, input.emit, { discard: true });
          const emitted =
            options.releaseSchedule === true
              ? emitUpdates.pipe(
                  Effect.ensuring(
                    Effect.sync(() => {
                      flushScheduled = false;
                    }),
                  ),
                )
              : emitUpdates;
          return Effect.map(emitted, () => {
            for (const message of drained) {
              if (options.completed) {
                buffered.delete(providerTextBufferKey(message.turnId, message.itemId));
              } else {
                message.dirty = false;
              }
            }
          });
        }),
      );

    const flushDirty = drain({ completed: false, onlyDirty: true, releaseSchedule: true });

    const addDelta = (turnId: string, itemId: string, delta: string) => {
      const key = providerTextBufferKey(turnId, itemId);
      const existing = buffered.get(key);
      if (existing === undefined) {
        buffered.set(key, { turnId, itemId, text: delta, dirty: true });
      } else {
        existing.text += delta;
        existing.dirty = true;
      }
    };

    const appendAndSchedule = Effect.fnUntraced(function* (
      turnId: string,
      itemId: string,
      delta: string,
    ) {
      const shouldSchedule = yield* withFlushLock(
        Effect.sync(() => {
          addDelta(turnId, itemId, delta);
          const schedule = !flushScheduled;
          flushScheduled = true;
          return schedule;
        }),
      );
      if (shouldSchedule) {
        yield* Effect.sleep(Duration.millis(Math.max(1, input.flushIntervalMs))).pipe(
          Effect.andThen(flushDirty),
          Effect.interruptible,
          // Runs up to its sleep right here, which spares it a wake-up of its own.
          Effect.forkIn(coalescerScope, { startImmediately: true }),
        );
      }
    });

    return {
      reset: (turnId, itemId) =>
        withFlushLock(
          Effect.sync(() => {
            const previous = buffered.get(providerTextBufferKey(turnId, itemId));
            if (previous === undefined) return;
            previous.text = "";
            previous.dirty = true;
          }),
        ),
      append: ({ turnId, itemId, delta }) =>
        delta.length === 0
          ? Effect.void
          : Effect.suspend(() => {
              // The next flush is on its way and none is running: only the text changes.
              if (flushScheduled && !flushing) {
                addDelta(turnId, itemId, delta);
                return Effect.void;
              }
              return Effect.uninterruptible(appendAndSchedule(turnId, itemId, delta));
            }),
      complete: ({ turnId, itemId, finalText, emitEmpty = true }) =>
        withFlushLock(
          Effect.suspend(() => {
            const key = providerTextBufferKey(turnId, itemId);
            const text = finalText !== undefined ? finalText : (buffered.get(key)?.text ?? "");
            const forget = () => {
              buffered.delete(key);
              return text;
            };
            return emitEmpty || text.length > 0
              ? Effect.map(input.emit({ turnId, itemId, text, completed: true }), forget)
              : Effect.sync(forget);
          }),
        ),
      flushTurn: (turnId, discardItem) =>
        drain({
          turnId,
          completed: true,
          onlyDirty: false,
          ...(discardItem ? { discardItem } : {}),
        }),
    };
  },
);
