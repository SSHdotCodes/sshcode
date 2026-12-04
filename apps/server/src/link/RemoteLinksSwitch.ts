import { ThreadLinkError } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as ServerSettings from "../serverSettings.ts";

/** `unknown` until the setting has been read: a failed read is neither on nor off. */
export type RemoteLinksState = "on" | "off" | "unknown";

/**
 * The owner's switch for links with other computers (`remoteLinks` in server settings, absent =
 * off). While not on nothing link-shaped answers: no capability, 404 on the link routes, every
 * remote-link action and link tool unavailable. Each service that accepts, stores, redeems or
 * dials a link reads it at its
 * own entry, and treats a missing switch as off.
 *
 * Only a read that says off (or absent) ends links, deletes credentials or unlinks chats. While
 * the value is unknown the services refuse like off and destroy nothing.
 */
export class RemoteLinksSwitch extends Context.Service<
  RemoteLinksSwitch,
  {
    /** True only while the setting is read as on. Answered from memory. */
    readonly enabled: Effect.Effect<boolean>;
    readonly state: Effect.Effect<RemoteLinksState>;
    /** The current state, then every change. */
    readonly changes: Stream.Stream<RemoteLinksState>;
    /** Owner-only: persist `remoteLinks: true` and flip the in-memory switch synchronously. */
    readonly turnOn?: Effect.Effect<void, ThreadLinkError>;
    /** Owner-only: roll back `remoteLinks: false` if a one-step paste fails to redeem. */
    readonly turnOff?: Effect.Effect<void, ThreadLinkError>;
  }
>()("t3/link/RemoteLinksSwitch") {}

const stateOf = (value: { readonly remoteLinks?: boolean | undefined }): RemoteLinksState =>
  value.remoteLinks === true ? "on" : "off";

const RETRY_FIRST = Duration.seconds(1);
const RETRY_MAX = Duration.minutes(1);

/**
 * Reads the setting once, at its first use (without provider secrets), then follows the settings
 * change subscription. A failed read is `unknown` and is retried with a backoff until it answers.
 */
export const layerSwitch = Layer.effect(
  RemoteLinksSwitch,
  Effect.gen(function* () {
    const settings = yield* ServerSettings.ServerSettingsService;
    const scope = yield* Effect.scope;
    const ref = yield* SubscriptionRef.make<RemoteLinksState | "unread">("unread");
    // Subscribed before the first read so a change between the two is not lost.
    const subscribed = yield* Effect.exit(settings.subscribeChanges);
    if (Exit.isSuccess(subscribed))
      yield* subscribed.value.pipe(
        Stream.runForEach((value) => SubscriptionRef.set(ref, stateOf(value))),
        Effect.forkScoped,
      );
    else yield* Effect.logWarning("remote links switch could not follow settings changes");
    const read = Effect.exit(settings.getProviderPolicy).pipe(
      Effect.map((exit): RemoteLinksState =>
        Exit.isSuccess(exit) ? stateOf(exit.value) : "unknown",
      ),
    );
    const retry = Effect.gen(function* () {
      let delay = RETRY_FIRST;
      while ((yield* SubscriptionRef.get(ref)) === "unknown") {
        yield* Effect.logWarning("remote links setting unreadable; links stay closed, retrying");
        yield* Effect.sleep(delay);
        const next = yield* read;
        if (next !== "unknown")
          yield* SubscriptionRef.update(ref, (current) => (current === "unknown" ? next : current));
        delay = Duration.min(Duration.times(delay, 2), RETRY_MAX);
      }
    });
    const load = yield* Effect.cached(
      Effect.gen(function* () {
        if ((yield* SubscriptionRef.get(ref)) !== "unread") return;
        const first = yield* read;
        yield* SubscriptionRef.update(ref, (current) => (current === "unread" ? first : current));
        if (first === "unknown") yield* retry.pipe(Effect.forkIn(scope));
      }),
    );
    const state = Effect.andThen(load, SubscriptionRef.get(ref)).pipe(
      Effect.map((value): RemoteLinksState => (value === "unread" ? "unknown" : value)),
    );
    return {
      enabled: Effect.map(state, (value) => value === "on"),
      state,
      changes: Stream.unwrap(
        Effect.as(
          load,
          SubscriptionRef.changes(ref).pipe(
            Stream.filter((value): value is RemoteLinksState => value !== "unread"),
            Stream.changes,
          ),
        ),
      ),
      turnOn: settings.updateSettings({ remoteLinks: true }).pipe(
        Effect.tap((next) => SubscriptionRef.set(ref, stateOf(next))),
        Effect.asVoid,
        Effect.mapError(() => new ThreadLinkError({ message: "Could not enable remote links." })),
      ),
      turnOff: settings.updateSettings({ remoteLinks: false }).pipe(
        Effect.tap((next) => SubscriptionRef.set(ref, stateOf(next))),
        Effect.asVoid,
        Effect.mapError(() => new ThreadLinkError({ message: "Could not disable remote links." })),
      ),
    };
  }),
);

/** A switch that holds one state; for tests that build a link service on its own. */
export const layerFixed = (state: RemoteLinksState) =>
  Layer.succeed(RemoteLinksSwitch, {
    enabled: Effect.succeed(state === "on"),
    state: Effect.succeed(state),
    changes: Stream.make(state),
  });
