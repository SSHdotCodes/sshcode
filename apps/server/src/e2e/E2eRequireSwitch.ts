/**
 * The switch to require mode (design v3 §17.2 step 6, amendments A-E7a.1,
 * A-E7a.2, A-E7a.6).
 *
 * - Automatic, once per Mac: the first CONTROL `pinned` from an enrolled
 *   device while `requireOnAt` is null (E5 calls `maybeRun`).
 * - Owner: require on (every off-to-on change revokes again) and off; reset.
 * - Every start, and hourly: if require is on and the last revocation is
 *   missing or older than `requireOnAt`, revoke again, then record
 *   `revokedAt`. Enforcement never waits for this (A-E7a.2); it only cleans.
 *
 * The switch revokes all sessions except `desktop-bootstrap`, revokes every pairing link
 * and the asset URL signing key, and turns off Outside agents.
 */
import { nodeNoisePrimitives } from "@t3tools/shared/e2e/node";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Semaphore from "effect/Semaphore";

import * as PairingGrantStore from "../auth/PairingGrantStore.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Devices from "./E2eDeviceStore.ts";
import { E2eSwitch } from "./E2eSocket.ts";
import { DESKTOP_BOOTSTRAP_SUBJECT, e2eRequireStrict } from "./E2eRequire.ts";

const ASSET_SIGNING_SECRET = "asset-access-signing-key";

export class E2eRequireSwitch extends Context.Service<
  E2eRequireSwitch,
  {
    /** A-E7a.1. Never fails: a failed switch is retried by the next `pinned`. */
    readonly maybeRun: (deviceId: string) => Effect.Effect<void>;
    /** Owner action (OwnerSession or control channel). */
    readonly setRequire: (on: boolean) => Effect.Effect<void, Devices.DeviceStoreError>;
    /**
     * Owner action. Keeps `requireOnAt`. A reset of unreadable keys turns require on and
     * revokes where require mode was on, or under `e2eSocket: true`; otherwise it stays off.
     */
    readonly reset: Effect.Effect<void, Devices.DeviceStoreError>;
    /** Revoke again when the last revocation is missing or older than `requireOnAt`. */
    readonly finish: Effect.Effect<void, Devices.DeviceStoreError>;
  }
>()("t3/e2e/E2eRequireSwitch") {}

const epoch = (iso: string) => DateTime.toEpochMillis(DateTime.makeUnsafe(iso));

export const make = Effect.gen(function* () {
  const store = yield* Devices.E2eDeviceStore;
  const sessions = yield* SessionStore.SessionStore;
  const links = yield* PairingGrantStore.PairingGrantStore;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const settings = yield* ServerSettings.ServerSettingsService;
  const strict = yield* e2eRequireStrict.pipe(
    Effect.provideService(ServerSettings.ServerSettingsService, settings),
  );
  const mutex = yield* Semaphore.make(1);
  const nowIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));
  const persistError = () => new Devices.DeviceStoreError({ reason: "persist" });

  // Each step is idempotent, so a crash part-way is finished by the next run.
  const revoke = Effect.gen(function* () {
    const active = yield* sessions.listActive();
    yield* Effect.forEach(
      active.filter((session) => session.subject !== DESKTOP_BOOTSTRAP_SUBJECT),
      (session) => sessions.revoke(session.sessionId),
      { discard: true },
    );
    const pairingLinks = yield* links.listActive();
    yield* Effect.forEach(pairingLinks, (link) => links.revoke(link.id), { discard: true });
    const key = nodeNoisePrimitives.randomBytes(32);
    yield* secrets
      .set(ASSET_SIGNING_SECRET, key, { durable: true })
      .pipe(Effect.ensuring(Effect.sync(() => key.fill(0))));
    if ((yield* settings.getSettings).outsideAgents) {
      yield* settings.updateSettings({ outsideAgents: false });
    }
  }).pipe(Effect.mapError(persistError));

  const finishUnlocked = Effect.gen(function* () {
    const state = yield* store.state;
    if (state.status === "locked") return;
    const { require, requireOnAt, revokedAt } = state.document;
    if (!require) return;
    if (revokedAt !== null && requireOnAt !== null && epoch(revokedAt) >= epoch(requireOnAt)) {
      return;
    }
    yield* revoke;
    const at = yield* nowIso;
    yield* store.updatePolicy(() => ({ revokedAt: at }));
  });

  // Step 1 is durable before anything is revoked, so enforcement starts first.
  const turnOn = Effect.gen(function* () {
    const at = yield* nowIso;
    yield* store.updatePolicy(() => ({
      require: true,
      requireOnAt: at,
      revokedAt: null,
      notValidBefore: at,
      plainSessions: [],
      plainLinks: [],
    }));
    yield* finishUnlocked;
  });

  const locked = mutex.withPermits(1);
  const finish = locked(finishUnlocked);

  const service = E2eRequireSwitch.of({
    maybeRun: (deviceId) =>
      locked(
        Effect.gen(function* () {
          const state = yield* store.state;
          if (state.status === "locked") return;
          const { requireOnAt, devices } = state.document;
          if (requireOnAt !== null || !devices.some((device) => device.id === deviceId)) return;
          yield* turnOn;
        }),
      ).pipe(
        Effect.catch(() => Effect.logWarning("The end-to-end require switch did not finish.")),
      ),
    setRequire: (on) =>
      locked(
        Effect.gen(function* () {
          const state = yield* store.state;
          if (state.status === "locked") {
            return yield* new Devices.DeviceStoreError({ reason: "locked" });
          }
          if (!on) {
            if (state.document.require) yield* store.updatePolicy(() => ({ require: false }));
            return;
          }
          yield* state.document.require ? finishUnlocked : turnOn;
        }),
      ),
    reset: locked(
      Effect.gen(function* () {
        const before = yield* store.state;
        yield* store.reset;
        // Under `e2eSocket: true` unreadable keys count as require mode on, so does their reset.
        const unknown = before.status === "locked" && !before.requireWasOn;
        yield* unknown && strict ? turnOn : finishUnlocked;
      }),
    ),
    finish,
  });

  // Before serving anything (§17.2 step 6), then hourly with the allow-list prune.
  yield* finish.pipe(
    Effect.catch(() => Effect.logWarning("The end-to-end start-up revocation did not finish.")),
  );
  yield* store.prunePlaintext.pipe(
    Effect.andThen(finish),
    Effect.catch(() => Effect.void),
    Effect.repeat(Schedule.spaced(Duration.hours(1))),
    Effect.delay(Duration.hours(1)),
    Effect.forkScoped,
  );
  return service;
});

export const layer = Layer.effect(E2eRequireSwitch, make);

/** E5's hook, backed by this switch. */
export const layerSocketHook = Layer.effect(
  E2eSwitch,
  Effect.map(Effect.serviceOption(E2eRequireSwitch), (service) => ({
    // Absent (route tests): `pinned` changes nothing, as before E7a.
    maybeRun: (deviceId: string) =>
      Option.isSome(service) ? service.value.maybeRun(deviceId) : Effect.void,
  })),
);
