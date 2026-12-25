import {
  OwnerPhoneError,
  type EncryptedOnlyImpact,
  type EncryptedOnlySetInput,
  type EncryptedOnlyState,
  type OwnerPhoneClaimInput,
  type OwnerPhoneRemoveInput,
  type OwnerPhoneSyncInput,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";

import type * as Devices from "../e2e/E2eDeviceStore.ts";
import type { SetRequireOptions } from "../e2e/E2eRequireSwitch.ts";
import type { AuthenticatedSession } from "./EnvironmentAuth.ts";
import { isOwnerSession } from "./ownerAccess.ts";
import {
  claimOwnerPhonePairing,
  currentOwnerPhonePairing,
  listOwnerKeys,
  noteOwnerPhoneSession,
  ownerKeySessions,
  removeOwnerKey,
  setOwnerPhoneFromMac,
  startOwnerPhonePairing,
} from "./TrustedOwnerKeys.ts";

const fromTheMac = Effect.fail(new OwnerPhoneError({ message: "Manage phones from the Mac app." }));
const changeFromTheMac = Effect.fail(
  new OwnerPhoneError({ message: "Change this setting from the Mac app." }),
);

const ZERO_IMPACT: EncryptedOnlyImpact = {
  otherSessions: 0,
  pairingLinks: 0,
  guestLinks: 0,
  remoteLinks: 0,
  unsignedWebhooks: 0,
  outsideAgents: false,
  cloudSessions: 0,
};

const encryptedOnlyErrorMessage = (error: Devices.DeviceStoreError): string => {
  switch (error.reason) {
    case "no-encrypted-client":
      return "Open this computer on your phone once, then you can turn this on.";
    case "locked":
      return "This computer can't read its encryption keys. Restart SSHCode on it. If that doesn't help, use Reset to make new keys.";
    default:
      return "Could not save this setting. Try again.";
  }
};

export interface EncryptedOnlyHandlersConfig {
  readonly available: boolean;
  readonly requireState: Effect.Effect<EncryptedOnlyState>;
  readonly canEnable: Effect.Effect<boolean>;
  readonly impact: Effect.Effect<EncryptedOnlyImpact>;
  readonly setRequire: (
    on: boolean,
    options?: SetRequireOptions,
  ) => Effect.Effect<void, Devices.DeviceStoreError>;
  readonly reset: Effect.Effect<void, Devices.DeviceStoreError>;
}

/** The `ownerPhones.*` methods of one connection. */
export const ownerPhoneRpcHandlers = (connection: {
  readonly session: AuthenticatedSession;
  /** The owner on a direct connection, or a trusted phone inside the encrypted socket. */
  readonly directOwner: boolean;
  readonly encrypted: boolean;
  /** Direct owner link from a primary host over SSH forward, when supported. */
  readonly remoteOwnerLink?: boolean;
  readonly managedByPeer?: Effect.Effect<boolean>;
  /** Returns how many could not be ended. */
  readonly endSessions: (sessions: ReadonlyArray<string>) => Effect.Effect<number>;
  readonly scope: Scope.Scope;
  /** Encrypted-only switch state and actions. Absent in minimal tests: reports unavailable. */
  readonly encryptedOnly?: EncryptedOnlyHandlersConfig;
}) => {
  const { session, directOwner, endSessions, encryptedOnly } = connection;
  const remoteOwnerLink = connection.remoteOwnerLink === true;
  const managedByPeer = connection.managedByPeer ?? Effect.succeed(false);
  // Phones never manage phone keys or the encrypted-only switch, even an added one:
  // only a direct desktop owner connection does.
  const manages = directOwner && session.subject !== "cloud-connect";
  return {
    [WS_METHODS.ownerPhonesList]: () =>
      manages
        ? Effect.gen(function* () {
            const pairing = currentOwnerPhonePairing();
            return {
              phones: listOwnerKeys().map(({ thumbprint, label, trustedAt }) => ({
                id: thumbprint,
                label,
                trustedAt,
              })),
              ...(pairing ? { pairing } : {}),
              ...((yield* managedByPeer) ? { managedByMac: true } : {}),
            };
          })
        : fromTheMac,
    [WS_METHODS.ownerPhonesStartPairing]: () =>
      manages
        ? Effect.gen(function* () {
            if (yield* managedByPeer)
              return yield* new OwnerPhoneError({
                message: "Add your phone under Your phones on your primary Mac.",
              });
            return startOwnerPhonePairing();
          })
        : fromTheMac,
    [WS_METHODS.ownerPhonesRemove]: (input: OwnerPhoneRemoveInput) =>
      manages
        ? Effect.gen(function* () {
            const sessions = ownerKeySessions(input.id);
            const removed = removeOwnerKey(input.id);
            // End its live connections now; it signs in again with plain rights.
            if (removed && (yield* endSessions(sessions)) > 0)
              return yield* new OwnerPhoneError({
                message: "Removed, but some of its connections are still open. Try Remove again.",
              });
            return { removed };
          }).pipe(Effect.uninterruptible)
        : fromTheMac,
    // The phone's own key, by the code shown on the Mac. The proof is bound to this
    // session's key, so even a relay that read it could not use it for another key.
    // Only inside the encrypted socket: outside it a relay could hold the proof and
    // guess the code offline before the phone's claim arrives.
    [WS_METHODS.ownerPhonesClaim]: (input: OwnerPhoneClaimInput) =>
      connection.encrypted &&
      isOwnerSession(session) &&
      session.subject === "cloud-connect" &&
      session.method === "dpop-access-token" &&
      session.proofKeyThumbprint
        ? Effect.gen(function* () {
            const key = session.proofKeyThumbprint!;
            const replaced = sessionsOfOthers(key);
            const result = claimOwnerPhonePairing(key, input.proof);
            if (result !== "trusted") return { result };
            // This session is the one to end, even if others pushed it out of memory.
            noteOwnerPhoneSession(key, session.sessionId);
            // Snapshot only pre-trust sessions so a phone that already reconnected within
            // 3 seconds with owner rights isn't signed out again.
            const preTrustSessions = ownerKeySessions(key);
            // Reconnect it so its next connection carries owner rights.
            yield* Effect.sleep("3 seconds").pipe(
              Effect.andThen(Effect.suspend(() => endSessions(preTrustSessions))),
              Effect.interruptible,
              Effect.forkIn(connection.scope),
            );
            // The phone it replaced lost its rights with the save; this signs it out too.
            yield* endSessions(replaced);
            return { result };
          }).pipe(Effect.uninterruptible)
        : Effect.fail(
            new OwnerPhoneError({
              message: "Add this phone from the phone app over its encrypted connection.",
            }),
          ),
    // One way, primary host to synced peer. Refused unless accepted on a managed peer over a
    // direct owner link.
    [WS_METHODS.ownerPhonesSync]: ({ phone }: OwnerPhoneSyncInput) =>
      Effect.gen(function* () {
        if (!remoteOwnerLink || !(yield* managedByPeer))
          return yield* new OwnerPhoneError({
            message: "Only the primary computer that owns this server can sync a phone to it.",
          });
        const replaced = sessionsOfOthers(phone);
        const added = phone !== null && !listOwnerKeys().some((key) => key.thumbprint === phone);
        const result = setOwnerPhoneFromMac(phone);
        if (result === "failed")
          return yield* new OwnerPhoneError({ message: "Couldn't save the phone. Try again." });
        if (result === "unchanged") return { changed: false };
        // A phone added while connected reconnects, so its next connection carries owner rights.
        yield* endSessions([...replaced, ...(added ? ownerKeySessions(phone) : [])]);
        return { changed: true };
      }).pipe(Effect.uninterruptible),
    // Readable by the direct owner AND the trusted owner phone.
    [WS_METHODS.ownerPhonesEncryptedOnlyGet]: () =>
      directOwner
        ? Effect.gen(function* () {
            if (!encryptedOnly?.available) {
              return {
                state: "off" as const,
                canEnable: false,
                canManage: manages,
                available: false,
                impact: ZERO_IMPACT,
              };
            }
            const [state, canEnable, impact] = yield* Effect.all([
              encryptedOnly.requireState,
              encryptedOnly.canEnable,
              manages ? encryptedOnly.impact : Effect.succeed(ZERO_IMPACT),
            ]);
            return {
              state,
              canEnable,
              canManage: manages,
              available: true,
              impact,
            };
          })
        : fromTheMac,
    // Changeable ONLY by a direct owner on the desktop app (or direct remote owner link).
    // A phone or relay session can never turn it on, off, or reset it.
    [WS_METHODS.ownerPhonesEncryptedOnlySet]: (input: EncryptedOnlySetInput) =>
      manages
        ? Effect.gen(function* () {
            if (!encryptedOnly?.available) {
              return yield* new OwnerPhoneError({
                message: "This setting isn't available on this computer.",
              });
            }
            const action =
              input.action === "on"
                ? encryptedOnly.setRequire(
                    true,
                    remoteOwnerLink ? { preserveSessionId: session.sessionId } : undefined,
                  )
                : input.action === "off"
                  ? encryptedOnly.setRequire(false)
                  : encryptedOnly.reset;
            yield* action.pipe(
              Effect.mapError(
                (error) => new OwnerPhoneError({ message: encryptedOnlyErrorMessage(error) }),
              ),
            );
            const [state, canEnable] = yield* Effect.all([
              encryptedOnly.requireState,
              encryptedOnly.canEnable,
            ]);
            return { state, canEnable };
          }).pipe(Effect.uninterruptible)
        : changeFromTheMac,
  };
};

/** Read before a change: a key's saved sessions go with it. */
const sessionsOfOthers = (key: string | null) =>
  listOwnerKeys()
    .filter(({ thumbprint }) => thumbprint !== key)
    .flatMap(({ thumbprint }) => ownerKeySessions(thumbprint));
