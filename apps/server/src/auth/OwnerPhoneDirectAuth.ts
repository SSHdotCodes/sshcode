// @effect-diagnostics nodeBuiltinImport:off - A keyed hash and a constant-time compare for challenges.
import * as NodeCrypto from "node:crypto";

import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

const SECOND_NANOS = 1_000_000_000n;
const NONCE_BYTES = 16;

/** A challenge is good for the period it was made in and the next: 30 to 60 seconds. */
const CHALLENGE_PERIOD_NANOS = 30n * SECOND_NANOS;
const ISSUANCE_WINDOW_NANOS = 600n * SECOND_NANOS;
export const OWNER_SESSION_ISSUANCES_PER_TEN_MIN = 12;

/**
 * Challenges for the trusted phone's direct sign-in, and what that phone has spent.
 *
 * Anyone may ask for a challenge, and behind the tunnel every stranger shares the phone's
 * address. So a challenge carries its own proof of origin instead of being remembered, and there
 * is no limit to run into: only a verified proof by the trusted key adds state here, which is
 * what bounds memory and sessions. A stranger's requests cost no more than on `/oauth/token`.
 *
 * Kept in memory with a key of its own, so a restart ends every open challenge. Times are
 * monotonic: a clock set back neither revives a challenge nor holds the phone back.
 */
export class OwnerPhoneDirectAuthState {
  readonly #key = NodeCrypto.randomBytes(32);
  readonly #spent = new Map<string, bigint>();
  #issued: ReadonlyArray<{ readonly thumbprint: string; readonly at: bigint }> = [];

  #seal(nonce: Uint8Array, period: bigint): Buffer {
    return NodeCrypto.createHmac("sha256", this.#key).update(nonce).update(`:${period}`).digest();
  }

  readonly issueChallenge = Effect.map(Clock.monotonicTimeNanos, (now) => {
    const nonce = NodeCrypto.randomBytes(NONCE_BYTES);
    return Buffer.concat([nonce, this.#seal(nonce, now / CHALLENGE_PERIOD_NANOS)]).toString(
      "base64url",
    );
  });

  /** Whether this process made `challenge` within the last minute. Spends nothing. */
  readonly madeChallenge = (challenge: string) =>
    Effect.map(Clock.monotonicTimeNanos, (now) => {
      const bytes = Buffer.from(challenge, "base64url");
      // One spelling per challenge, or another one of the same bytes would count as unspent.
      if (bytes.toString("base64url") !== challenge) return false;
      const nonce = bytes.subarray(0, NONCE_BYTES);
      const seal = bytes.subarray(NONCE_BYTES);
      const period = now / CHALLENGE_PERIOD_NANOS;
      return [period, period - 1n].some((candidate) => {
        const expected = this.#seal(nonce, candidate);
        return seal.length === expected.length && NodeCrypto.timingSafeEqual(seal, expected);
      });
    });

  /** Uses a challenge up. False when it already was. Call only for a verified trusted key. */
  readonly spendChallenge = (challenge: string) =>
    Effect.map(Clock.monotonicTimeNanos, (now) => {
      for (const [spent, at] of this.#spent) {
        if (now - at > 2n * CHALLENGE_PERIOD_NANOS) this.#spent.delete(spent);
      }
      if (this.#spent.has(challenge)) return false;
      this.#spent.set(challenge, now);
      return true;
    });

  /** Limits the sessions one trusted key may start, so a phone gone wrong can't fill the table. */
  readonly allowSession = (thumbprint: string) =>
    Effect.map(Clock.monotonicTimeNanos, (now) => {
      this.#issued = this.#issued.filter(({ at }) => now - at < ISSUANCE_WINDOW_NANOS);
      const mine = this.#issued.filter((issued) => issued.thumbprint === thumbprint);
      if (mine.length >= OWNER_SESSION_ISSUANCES_PER_TEN_MIN) return false;
      this.#issued = [...this.#issued, { thumbprint, at: now }];
      return true;
    });
}
