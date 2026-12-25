import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import {
  managedTunnelStartupAction,
  retryDesiredLinkReconcile,
  retryManagedTunnelRegistration,
} from "./managedTunnelStartup.ts";

describe("managedTunnelStartupAction", () => {
  const config = {
    providerKind: "cloudflare_tunnel" as const,
    connectorToken: "connector-token",
    tunnelId: "tunnel-1",
  };

  it("requests tunnel recovery only when the relay proves it is needed", () => {
    expect(
      managedTunnelStartupAction({
        wantsCliLink: true,
        registration: { status: "recovery_required", config },
      }),
    ).toEqual({ action: "request_recovery", config });
  });

  it("creates a desired CLI link only when no local managed link exists", () => {
    expect(
      managedTunnelStartupAction({
        wantsCliLink: true,
        registration: { status: "not_linked" },
      }),
    ).toEqual({ action: "reconcile_link" });
  });

  it.each(["ready", "unavailable", "revoked"] as const)(
    "does not provision after a %s registration result",
    (status) => {
      expect(
        managedTunnelStartupAction({
          wantsCliLink: true,
          registration: { status },
        }),
      ).toEqual({ action: "none" });
    },
  );
});

describe("retryManagedTunnelRegistration", () => {
  it.effect("does not fall back or retry when registration is permanently rejected", () =>
    Effect.gen(function* () {
      let attempts = 0;
      let fallbacks = 0;
      const error = yield* Effect.flip(
        retryManagedTunnelRegistration(
          Effect.suspend(() => {
            attempts += 1;
            return Effect.fail("not authorized");
          }),
          () => false,
          Effect.sync(() => {
            fallbacks += 1;
          }),
        ),
      );
      expect(error).toBe("not authorized");
      expect(attempts).toBe(1);
      expect(fallbacks).toBe(0);
    }),
  );

  it.effect("stops retrying after the retry window so startup can fall back", () =>
    Effect.gen(function* () {
      let attempts = 0;
      const registration = Effect.suspend(() => {
        attempts += 1;
        return Effect.fail("relay unavailable" as const);
      });
      const fiber = yield* Effect.forkChild(
        Effect.flip(retryManagedTunnelRegistration(registration, () => true)),
        { startImmediately: true },
      );
      yield* TestClock.adjust("15 minutes");
      expect(yield* Fiber.join(fiber)).toBe("relay unavailable");
      // Capped at 30 seconds between attempts, ten minutes allows a bounded run.
      expect(attempts).toBeGreaterThan(5);
      expect(attempts).toBeLessThan(60);
    }),
  );

  it.effect("waits for successful registration before it activates the connector", () =>
    Effect.gen(function* () {
      const firstAttempt = yield* Deferred.make<void>();
      let attempts = 0;
      let activations = 0;
      let reconciliations = 0;
      const registration = Effect.suspend(() => {
        attempts += 1;
        if (attempts === 1) {
          return Deferred.succeed(firstAttempt, undefined).pipe(
            Effect.andThen(Effect.fail("relay unavailable" as const)),
          );
        }
        return Effect.succeed({ status: "ready" as const });
      });
      const startup = retryManagedTunnelRegistration(registration, () => true).pipe(
        Effect.tap((result) =>
          Effect.sync(() => {
            const action = managedTunnelStartupAction({ wantsCliLink: true, registration: result });
            if (action.action === "reconcile_link") {
              reconciliations += 1;
            }
            activations += 1;
          }),
        ),
      );

      const fiber = yield* Effect.forkChild(startup, { startImmediately: true });
      yield* Deferred.await(firstAttempt);
      expect(attempts).toBe(1);
      expect(activations).toBe(0);

      yield* TestClock.adjust("2 seconds");
      yield* Fiber.join(fiber);

      expect(attempts).toBe(2);
      expect(activations).toBe(1);
      expect(reconciliations).toBe(0);
    }),
  );
});

describe("retryDesiredLinkReconcile", () => {
  const linkOnceUp = (upAfter: Duration.Input, failure: "offline" | "refused") =>
    Effect.gen(function* () {
      let up = false;
      let attempts = 0;
      const fiber = yield* Effect.forkChild(
        Effect.exit(
          retryDesiredLinkReconcile(
            Effect.suspend(() => {
              attempts += 1;
              return up ? Effect.succeed("managed" as const) : Effect.fail(failure);
            }),
            () => true,
            (error) => error === "offline",
          ),
        ),
        { startImmediately: true },
      );
      yield* TestClock.adjust(upAfter);
      up = true;
      const before = attempts;
      yield* TestClock.adjust("1 minute");
      return { exit: yield* Fiber.join(fiber), before, attempts };
    });

  it.effect("links a computer that got its internet hours after its start", () =>
    Effect.gen(function* () {
      const { exit, before } = yield* linkOnceUp("6 hours", "offline");
      expect(exit).toEqual(Exit.succeed("managed"));
      // Two tries a minute at most, as for a stored tunnel.
      expect(before).toBeLessThan(6 * 60 * 3);
    }),
  );

  it.effect("stops asking after the window when the answer was a refusal", () =>
    Effect.gen(function* () {
      const { exit, before, attempts } = yield* linkOnceUp("1 hour", "refused");
      expect(exit).toEqual(Exit.fail("refused"));
      expect(before).toBeLessThan(60);
      expect(attempts).toBe(before);
    }),
  );

  it.effect(
    "stops immediately on a refusal after being offline past the initial window, without bursting",
    () =>
      Effect.gen(function* () {
        let failure: "offline" | "refused" = "offline";
        let attempts = 0;
        let refusedAttempts = 0;
        const fiber = yield* Effect.forkChild(
          Effect.exit(
            retryDesiredLinkReconcile(
              Effect.suspend(() => {
                attempts += 1;
                if (failure === "refused") refusedAttempts += 1;
                return Effect.fail(failure);
              }),
              () => true,
              (error) => error === "offline",
            ),
          ),
          { startImmediately: true },
        );
        // After the 10-minute initial window, retries must stay at the 30s cadence instead of
        // resetting to 1s bursts every 10 minutes.
        yield* TestClock.adjust("10 minutes");
        const afterWindow = attempts;
        yield* TestClock.adjust("1 minute");
        expect(attempts - afterWindow).toBeLessThanOrEqual(3);

        // Once the network returns with a refusal, stop on that first refusal instead of retrying
        // for another 10 minutes.
        failure = "refused";
        yield* TestClock.adjust("10 minutes");
        expect(yield* Fiber.join(fiber)).toEqual(Exit.fail("refused"));
        expect(refusedAttempts).toBe(1);
      }),
  );
});
