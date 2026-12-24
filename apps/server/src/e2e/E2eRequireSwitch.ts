/**
 * The switch for encrypted-only remote connections (require mode).
 *
 * - Default OFF: nothing turns it on automatically.
 * - Owner: explicit turn on (every off-to-on change revokes again) and off; reset.
 * - No lock-out: turning on requires at least one currently trusted owner phone or enrolled
 *   device that has connected with encryption to this computer. Turning off works in on/off,
 *   and reset always recovers from locked (or resets keys) back to off.
 * - Every start, and hourly: if require is on and the last revocation is
 *   missing or older than `requireOnAt`, revoke again, then record
 *   `revokedAt`. Enforcement never waits for this (A-E7a.2); it only cleans.
 *
 * Revocation: every session whose subject is not `desktop-bootstrap`, every pairing link,
 * the asset URL signing key, any open phone pairing code, and Outside agents turned off.
 * Trusted owner phones are preserved across turning require on (only `reset` forgets them).
 */
import type { AuthSessionId } from "@t3tools/contracts";
import { nodeNoisePrimitives } from "@t3tools/shared/e2e/node";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Semaphore from "effect/Semaphore";

import * as PairingGrantStore from "../auth/PairingGrantStore.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import {
  cancelOwnerPhonePairing,
  clearOwnerKeys,
  hasTrustedOwnerKeyWithEncryptedConnection,
} from "../auth/TrustedOwnerKeys.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Devices from "./E2eDeviceStore.ts";
import { DESKTOP_BOOTSTRAP_SUBJECT, e2eRequireStrict } from "./E2eRequire.ts";

const ASSET_SIGNING_SECRET = "asset-access-signing-key";

export interface SetRequireOptions {
  /**
   * Preserves the caller's own verified direct owner session across turning require mode on
   * so the owner is not disconnected.
   */
  readonly preserveSessionId?: AuthSessionId;
}

export class E2eRequireSwitch extends Context.Service<
  E2eRequireSwitch,
  {
    /** Whether at least one trusted phone or enrolled device has connected with encryption. */
    readonly canEnable: Effect.Effect<boolean>;
    /** Owner action (direct desktop owner or local control channel). */
    readonly setRequire: (
      on: boolean,
      options?: SetRequireOptions,
    ) => Effect.Effect<void, Devices.DeviceStoreError>;
    /**
     * Owner action. Generates new encryption keys, clears enrolled devices and trusted phones,
     * revokes stale sessions if require mode was active, and always leaves require mode off.
     */
    readonly reset: Effect.Effect<void, Devices.DeviceStoreError>;
    /** Revoke again when the last revocation is missing or older than `requireOnAt`. */
    readonly finish: Effect.Effect<void, Devices.DeviceStoreError>;
  }
>()("t3/e2e/E2eRequireSwitch") {}

const epoch = (iso: string) => DateTime.toEpochMillis(DateTime.makeUnsafe(iso));

const isPreservableOwnerSession = (subject: string) =>
  subject !== "cloud-connect" &&
  subject !== "mcp-client" &&
  subject !== "reusable-dev-token" &&
  !subject.startsWith("guest:");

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

  const clearOwnerPhones = Effect.sync(clearOwnerKeys).pipe(
    Effect.flatMap((ok) => (ok ? Effect.void : Effect.fail(persistError()))),
  );

  const canEnable: Effect.Effect<boolean> = Effect.gen(function* () {
    const state = yield* store.state;
    if (state.status === "locked") return false;
    if (hasTrustedOwnerKeyWithEncryptedConnection()) return true;
    return yield* store.hasVerifiedEncryptedDevice;
  });

  // Each step is idempotent, so a crash part-way is finished by the next run.
  const revoke = (preserveSessionId?: AuthSessionId) =>
    Effect.gen(function* () {
      const active = yield* sessions.listActive();
      yield* Effect.forEach(
        active.filter(
          (session) =>
            session.subject !== DESKTOP_BOOTSTRAP_SUBJECT &&
            (preserveSessionId === undefined || session.sessionId !== preserveSessionId),
        ),
        (session) => sessions.revoke(session.sessionId),
        { discard: true },
      );
      const pairingLinks = yield* links.listActive();
      yield* Effect.forEach(pairingLinks, (link) => links.revoke(link.id), { discard: true });
      cancelOwnerPhonePairing();
      const key = nodeNoisePrimitives.randomBytes(32);
      yield* secrets
        .set(ASSET_SIGNING_SECRET, key, { durable: true })
        .pipe(Effect.ensuring(Effect.sync(() => key.fill(0))));
      if ((yield* settings.getSettings).outsideAgents) {
        yield* settings.updateSettings({ outsideAgents: false });
      }
    }).pipe(Effect.mapError(persistError));

  const finishUnlocked = (preserveSessionId?: AuthSessionId) =>
    Effect.gen(function* () {
      const state = yield* store.state;
      if (state.status === "locked") return;
      const { require, requireOnAt, revokedAt } = state.document;
      if (!require) return;
      if (revokedAt !== null && requireOnAt !== null && epoch(revokedAt) >= epoch(requireOnAt)) {
        return;
      }
      yield* revoke(preserveSessionId);
      const at = yield* nowIso;
      yield* store.updatePolicy(() => ({ revokedAt: at }));
    });

  // Step 1 is durable before anything is revoked, so enforcement starts first.
  const turnOn = (preserveSessionId?: AuthSessionId) =>
    Effect.gen(function* () {
      const at = yield* nowIso;
      let preserved: ReadonlyArray<typeof Devices.PlainSession.Type> = [];
      let keptId: AuthSessionId | undefined;
      if (preserveSessionId !== undefined) {
        const active = yield* sessions.listActive().pipe(Effect.mapError(persistError));
        const match = active.find(
          (session) =>
            session.sessionId === preserveSessionId && isPreservableOwnerSession(session.subject),
        );
        if (match !== undefined) {
          keptId = match.sessionId;
          preserved = [
            {
              id: match.sessionId,
              kind: match.method,
              label: match.client.label ?? match.subject,
              issuedAt: at,
              expiresAt: DateTime.formatIso(match.expiresAt),
            },
          ];
        }
      }
      yield* store.updatePolicy(() => ({
        require: true,
        requireOnAt: at,
        revokedAt: null,
        notValidBefore: at,
        plainSessions: preserved,
        plainLinks: [],
      }));
      yield* finishUnlocked(keptId);
    });

  const locked = mutex.withPermits(1);
  const finish = locked(finishUnlocked());

  const service = E2eRequireSwitch.of({
    canEnable,
    setRequire: (on, options) =>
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
          if (!(yield* canEnable)) {
            return yield* new Devices.DeviceStoreError({ reason: "no-encrypted-client" });
          }
          yield* state.document.require
            ? finishUnlocked(options?.preserveSessionId)
            : turnOn(options?.preserveSessionId);
        }),
      ),
    reset: locked(
      Effect.gen(function* () {
        const before = yield* store.state;
        const shouldRevoke =
          before.status === "locked" ? before.requireWasOn || strict : before.require;
        yield* store.reset;
        yield* clearOwnerPhones;
        if (shouldRevoke) {
          yield* revoke();
        }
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
