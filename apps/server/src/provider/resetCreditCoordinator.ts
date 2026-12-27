/**
 * Redeeming a reset credit is an account-level action: instances that share
 * the directory holding a provider's login share the credit, so their
 * redemptions must serialise on that directory, not the instance. This
 * service shares one outcome across overlapping confirmations. A retry after
 * a timeout re-sends the same attempt.
 *
 * @module provider/resetCreditCoordinator
 */
import type { ProviderConsumeResetCreditOutcome } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Crypto from "effect/Crypto";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as PlatformError from "effect/PlatformError";
import * as Semaphore from "effect/Semaphore";

interface AccountRedemptionState {
  readonly lock: Semaphore.Semaphore;
  pendingKey: string | null;
  outcome?: ProviderConsumeResetCreditOutcome;
}

export class ResetCreditCoordinator extends Context.Service<
  ResetCreditCoordinator,
  {
    /**
     * Run `consume` under the account's lock with a stable idempotency key.
     * The key is cleared when the provider reports an outcome, or when
     * `isSettled` says a failure was a final answer (such as a cooldown).
     * Any other failure (timeout included) keeps it so the next attempt is
     * the same attempt.
     */
    readonly redeem: <E, R>(
      accountKey: string,
      consume: (idempotencyKey: string) => Effect.Effect<ProviderConsumeResetCreditOutcome, E, R>,
      isSettled?: (error: E) => boolean,
    ) => Effect.Effect<ProviderConsumeResetCreditOutcome, E | PlatformError.PlatformError, R>;
  }
>()("t3/provider/resetCreditCoordinator") {}

/** @public Service construction is part of the canonical Effect module API. */
export const make = Effect.gen(function* () {
  const crypto = yield* Crypto.Crypto;
  const pending = new Map<string, AccountRedemptionState>();

  const redeem: ResetCreditCoordinator["Service"]["redeem"] = (accountKey, consume, isSettled) =>
    Effect.gen(function* () {
      // Capture the same attempt before waiting. Only a caller arriving after the answer
      // can start a new redemption.
      const state: AccountRedemptionState = pending.get(accountKey) ?? {
        lock: Semaphore.makeUnsafe(1),
        pendingKey: null,
      };
      pending.set(accountKey, state);
      return yield* state.lock.withPermit(
        Effect.gen(function* () {
          if (state.outcome !== undefined) return state.outcome;
          state.pendingKey ??= yield* crypto.randomUUIDv4();
          const outcome = yield* consume(state.pendingKey).pipe(
            Effect.tapError((error) =>
              Effect.sync(() => {
                if (isSettled?.(error)) state.pendingKey = null;
              }),
            ),
          );
          state.outcome = outcome;
          pending.delete(accountKey);
          return outcome;
        }),
      );
    });

  return { redeem } satisfies ResetCreditCoordinator["Service"];
});

export const layer = Layer.effect(ResetCreditCoordinator, make);

/**
 * Self-contained for tests: a counter-backed Crypto so keys are deterministic
 * and distinct without the platform layer.
 */
export const layerTest = Layer.effect(
  ResetCreditCoordinator,
  Effect.gen(function* () {
    let counter = 0;
    return yield* make.pipe(
      Effect.provideService(
        Crypto.Crypto,
        Crypto.make({
          randomBytes: (size) => {
            counter += 1;
            return new Uint8Array(size).fill(counter);
          },
          digest: (_algorithm, data) => Effect.succeed(data),
        }),
      ),
    );
  }),
);
