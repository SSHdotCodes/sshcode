import type { EnvironmentId, ServerIntroduction } from "@t3tools/contracts";
import { type AdditionKey, ClientTrustError } from "@t3tools/shared/e2e/client/trustStore";
import { decodePairingServerKey } from "@t3tools/shared/remote";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { E2eClient } from "../e2e/client.ts";
import type { ConnectionCatalogEntry } from "./catalog.ts";
import { hasRelayRoute } from "./routes.ts";

/**
 * Rule K: a device that already saves a computer adds a T3 Connect route to any computer, new
 * or already saved, only with a key it already holds for that environment id, from an earlier
 * encrypted connection, a pairing link's `sk`, or an introduction by a server it trusts
 * (`ServerConfig.introductions`). Without one the relay would both
 * name the computer and carry the first handshake, so it could answer in its place. A device
 * with no saved computer at all has nothing to ask, and adds its first one as before.
 */
/** Why a T3 Connect addition is refused, in the phone's words and in a browser's. */
export const RELAY_NEEDS_CONFIRMING = {
  phone:
    "Scan this computer's pairing code, or connect to the computer that manages it so it can confirm it.",
  browser:
    "Open this computer's pairing link, or connect to the computer that manages it so it can confirm it.",
} as const;

export class RelayAdditionRefusedError extends Schema.TaggedError<RelayAdditionRefusedError>()(
  "RelayAdditionRefusedError",
  {
    environmentId: Schema.String,
    reason: Schema.Literals(["needs-confirming", "conflict", "unavailable"]),
    /** Where it is shown: a phone scans pairing codes, a browser opens pairing links. */
    surface: Schema.Literals(["phone", "browser"]),
    /** "unavailable" because the platform's computers were not known in time (`register`). */
    startingUp: Schema.optionalKey(Schema.Literal(true)),
  },
) {
  override get message(): string {
    if (this.startingUp === true) return "Still starting up. Try again in a moment.";
    switch (this.reason) {
      case "needs-confirming":
        return RELAY_NEEDS_CONFIRMING[this.surface];
      case "conflict":
        return "A computer this device trusts names a different encryption key for this computer than this device remembers, so it wasn't added.";
      case "unavailable":
        return "This device's encryption keys can't be read right now, so the computer wasn't added.";
    }
  }
}

export interface IntroductionConflict {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  /** The saved computer whose introduction disagreed, as this device names it. */
  readonly introducerLabel: string;
  /** The other saved computer that introduced a different key, when this device holds none. */
  readonly otherIntroducerLabel?: string;
  /** Whether this device keeps using a key it remembers or pinned for the computer. */
  readonly keepsRememberedKey: boolean;
}

/** The conflict alert's title, on every surface. */
export function introductionConflictTitle(conflict: IntroductionConflict): string {
  return `Key conflict for ${conflict.label}`;
}

/** What the conflict alert says, on every surface. */
export function introductionConflictMessage(conflict: IntroductionConflict): string {
  return conflict.keepsRememberedKey || conflict.otherIntroducerLabel === undefined
    ? `${conflict.introducerLabel} reports a different key for ${conflict.label}. Nothing changed: this device keeps the key it already trusts.`
    : `${conflict.otherIntroducerLabel} and ${conflict.introducerLabel} report different keys for ${conflict.label}. It was not added.`;
}

export interface IntroductionsState {
  /** Environments a trusted server introduced with a key this device stored. */
  readonly introduced: ReadonlySet<EnvironmentId>;
  /** Conflicts not yet shown to the user, each reported once. */
  readonly conflicts: ReadonlyArray<IntroductionConflict>;
}

/** What this device was introduced to, for rows that say "Needs confirming" and the one alert. */
export class Introductions extends Context.Service<
  Introductions,
  {
    readonly state: SubscriptionRef.SubscriptionRef<IntroductionsState>;
    readonly dismissConflict: (environmentId: EnvironmentId) => Effect.Effect<void>;
  }
>()("@t3tools/client-runtime/connection/introductions") {}

const EMPTY: IntroductionsState = { introduced: new Set(), conflicts: [] };

const introducedIds = (e2e: E2eClient["Service"]) =>
  Effect.tryPromise(() => e2e.platform.trust.readIntroductions()).pipe(
    Effect.map((entries) => new Set(entries.map((entry) => entry.environmentId as EnvironmentId))),
    Effect.orElseSucceed(() => new Set<EnvironmentId>()),
  );

export const make = Effect.gen(function* () {
  const e2e = yield* Effect.serviceOption(E2eClient);
  const state = yield* SubscriptionRef.make<IntroductionsState>(
    Option.isSome(e2e) ? { ...EMPTY, introduced: yield* introducedIds(e2e.value) } : EMPTY,
  );
  return Introductions.of({
    state,
    dismissConflict: (environmentId) =>
      SubscriptionRef.update(state, (current) => ({
        ...current,
        conflicts: current.conflicts.filter((each) => each.environmentId !== environmentId),
      })),
  });
});

export const layer = Layer.effect(Introductions, make);

/** What learning introductions needs; either may be absent on a client without them. */
export interface IntroductionServices {
  readonly e2e: Option.Option<E2eClient["Service"]>;
  readonly service: Option.Option<Introductions["Service"]>;
}

/** The saved computer whose config carries introductions. */
export interface Introducer {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  /** How this device names another saved computer, for a conflict between two introducers. */
  readonly labelOf?: (environmentId: EnvironmentId) => string | undefined;
}

/**
 * Stores what `introducer`'s config vouches for, when that config reached this device on a
 * trusted session (`sessionTrusted`). A config that came through T3 Connect without encryption
 * is the relay's to change, so it is ignored. A key that cannot be read is left out; one that
 * disagrees with a key this device holds, or, when it holds none, with another server's
 * introduction, is a conflict: reported once, naming both sides, and in effect for neither.
 */
export const learnIntroductions = Effect.fn("clientRuntime.introductions.learn")(function* (
  services: IntroductionServices,
  introducer: Introducer,
  input: {
    readonly trusted: boolean;
    readonly introductions: ReadonlyArray<ServerIntroduction>;
  },
) {
  if (!input.trusted) return;
  const { e2e, service } = services;
  if (Option.isNone(e2e) || e2e.value.platform.primitives === undefined) return;
  const offered = input.introductions.flatMap((entry) => {
    try {
      return [
        {
          environmentId: entry.environmentId,
          publicKey: decodePairingServerKey(entry.serverKey),
          label: entry.label,
        },
      ];
    } catch {
      return [];
    }
  });
  const trust = e2e.value.platform.trust;
  const introducedBy = introducer.environmentId;
  const fresh = yield* Effect.tryPromise(() =>
    trust.replaceIntroductions(introducedBy, offered),
  ).pipe(
    Effect.tapError((error) =>
      Effect.logWarning("Could not store a server's introductions.", { introducedBy, error }),
    ),
    Effect.orElseSucceed(() => []),
  );
  if (Option.isNone(service)) return;
  const introduced = yield* introducedIds(e2e.value);
  yield* SubscriptionRef.update(service.value.state, (current) => ({
    introduced,
    conflicts: [
      ...current.conflicts,
      ...fresh
        .filter(
          (each) => !current.conflicts.some((known) => known.environmentId === each.environmentId),
        )
        .map((each): IntroductionConflict => {
          const other =
            each.disagreesWith === undefined
              ? undefined
              : (introducer.labelOf?.(each.disagreesWith as EnvironmentId) ?? "Another computer");
          return {
            environmentId: each.environmentId as EnvironmentId,
            label: each.label,
            introducerLabel: introducer.label,
            keepsRememberedKey: each.keepsRememberedKey,
            ...(other === undefined ? {} : { otherIntroducerLabel: other }),
          };
        }),
    ],
  }));
});

/**
 * Re-reads which introductions are in effect, after a remembered key was forgotten: an
 * introduction that disagreed with it may take effect now.
 */
export const refreshIntroductions = Effect.fn("clientRuntime.introductions.refresh")(function* (
  services: IntroductionServices,
) {
  const { e2e, service } = services;
  if (Option.isNone(e2e) || Option.isNone(service)) return;
  const introduced = yield* introducedIds(e2e.value);
  yield* SubscriptionRef.update(service.value.state, (current) => ({ ...current, introduced }));
});

/**
 * Drops what a server leaving this device vouched for. Run after its own remembered key is
 * forgotten, so an introduction another server keeps for it takes effect again.
 */
export const forgetIntroductions = (services: IntroductionServices, introducedBy: EnvironmentId) =>
  learnIntroductions(
    services,
    { environmentId: introducedBy, label: "" },
    { trusted: true, introductions: [] },
  );

/** Which refusal sentence this client shows (`RELAY_NEEDS_CONFIRMING`). */
const refusalSurface = (e2e: Option.Option<E2eClient["Service"]>) =>
  Option.isSome(e2e) && e2e.value.platform.client.surface === "mobile" ? "phone" : "browser";

/** The key adding `environmentId` would use, under rule K. */
export const additionKey = Effect.fn("clientRuntime.introductions.additionKey")(function* (
  e2e: Option.Option<E2eClient["Service"]>,
  environmentId: EnvironmentId,
) {
  if (Option.isNone(e2e) || e2e.value.platform.primitives === undefined) return undefined;
  const trust = e2e.value.platform.trust;
  return yield* Effect.tryPromise({
    try: () => trust.readAdditionKey(environmentId),
    catch: () =>
      new RelayAdditionRefusedError({
        environmentId,
        reason: "unavailable",
        surface: refusalSurface(e2e),
      }),
  });
});

/**
 * Whether registering a T3 Connect route for `environmentId` falls under rule K, given what
 * this device saves: it does unless nothing is saved yet (the first computer) or that
 * computer already has its T3 Connect route.
 */
export function relayRouteNeedsKey(
  saved: ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>,
  environmentId: EnvironmentId,
): boolean {
  if (saved.size === 0) return false;
  const entry = saved.get(environmentId);
  return entry === undefined || !hasRelayRoute(entry);
}

/**
 * Rule K before a T3 Connect route is saved, for a new or a saved computer. Remembers an
 * introduced key before the caller registers, so the first T3 Connect handshake is checked
 * against it; a crash between the two leaves a key for an unsaved route, which only lets the
 * same computer be reached later with the same key.
 */
export const admitRelayAddition = Effect.fn("clientRuntime.introductions.admitRelayAddition")(
  function* (
    e2eService: Option.Option<E2eClient["Service"]>,
    saved: ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>,
    environmentId: EnvironmentId,
  ) {
    if (!relayRouteNeedsKey(saved, environmentId)) return;
    const key: AdditionKey | undefined = yield* additionKey(e2eService, environmentId);
    if (key === undefined || Option.isNone(e2eService))
      return yield* new RelayAdditionRefusedError({
        environmentId,
        reason: "needs-confirming",
        surface: refusalSurface(e2eService),
      });
    if (key.source === "remembered") return;
    const e2e = e2eService.value;
    yield* Effect.tryPromise({
      try: () =>
        e2e.platform.trust.rememberServerKey(
          environmentId,
          key.publicKey,
          e2e.platform.enrolledAt(),
        ),
      catch: (cause) =>
        new RelayAdditionRefusedError({
          environmentId,
          reason:
            cause instanceof ClientTrustError && cause.reason === "changed"
              ? "conflict"
              : "unavailable",
          surface: refusalSurface(e2eService),
        }),
    });
  },
);

/** The refusal when the platform's computers are still unknown after `register`'s wait. */
export const startingUpRefusal = (
  e2e: Option.Option<E2eClient["Service"]>,
  environmentId: EnvironmentId,
) =>
  new RelayAdditionRefusedError({
    environmentId,
    reason: "unavailable",
    surface: refusalSurface(e2e),
    startingUp: true,
  });

/**
 * Whether registering a T3 Connect route for `environmentId` would be refused by rule K now,
 * for rows that say "Needs confirming" before anyone taps. Mirrors `admitRelayAddition`; until
 * the platform's computers are known (`platformSettled`) what is saved is not, so it says yes.
 */
export const needsConfirming = Effect.fn("clientRuntime.introductions.needsConfirming")(function* (
  e2e: Option.Option<E2eClient["Service"]>,
  saved: ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>,
  environmentId: EnvironmentId,
  platformSettled: boolean,
) {
  if (!platformSettled) return true;
  if (!relayRouteNeedsKey(saved, environmentId)) return false;
  const key = yield* additionKey(e2e, environmentId).pipe(Effect.orElseSucceed(() => undefined));
  return key === undefined;
});
