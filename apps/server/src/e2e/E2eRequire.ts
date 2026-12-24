/**
 * Require mode's credential rule (design v3 amendments A-E7a.2, A-E7a.3).
 *
 * While require is on, a plaintext credential is accepted only when it is the
 * desktop app's own, or this server allow-listed it in `e2e-devices` when it
 * issued it; and, when it carries an issue time, that time is not before the
 * store's `notValidBefore`. `SessionStore` and `PairingGrantStore` read the
 * rule from memory on every check (no database read), and record what they
 * issue before returning it, so enforcement never depends on deleting rows.
 *
 * The rule follows the owner's require mode and nothing else. With require
 * mode off it refuses nothing, also when the device store cannot be read: the
 * encrypted socket is served to every install, and a damaged key file must not
 * lock an owner who never asked for require mode out of their own server. A
 * locked store refuses logins only where require mode was on
 * (`StoreState.requireWasOn`), or where the `e2eSocket` setting is `true`,
 * the owner's explicit strict form.
 *
 * `e2eSocket: false` (read once at start; the socket route reads the same
 * switch) turns the rule off with the socket: `current()` is always `off` and
 * nothing is recorded.
 */
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { isTrustedOwnerKey } from "../auth/TrustedOwnerKeys.ts";
import * as Devices from "./E2eDeviceStore.ts";
import * as ServerSettings from "../serverSettings.ts";

export const DESKTOP_BOOTSTRAP_SUBJECT = "desktop-bootstrap";

export interface RequirePolicy {
  readonly enforced: boolean;
  /** True when keys are unreadable and require enforcement is active; refuses all remote logins. */
  readonly locked: boolean;
  /** Epoch ms; credentials issued earlier are refused. */
  readonly notValidBefore: number | null;
  /** Allow-listed session ids with their allow-list issue time and expiry (epoch ms, null = none). */
  readonly sessions: ReadonlyMap<
    string,
    { readonly issuedAt: number; readonly expiresAt: number | null }
  >;
  readonly links: ReadonlySet<string>;
  readonly guestsAllowed: boolean;
}

export const OFF: RequirePolicy = {
  enforced: false,
  locked: false,
  notValidBefore: null,
  sessions: new Map(),
  links: new Set(),
  guestsAllowed: true,
};

const LOCKED: RequirePolicy = {
  enforced: true,
  locked: true,
  notValidBefore: null,
  sessions: new Map(),
  links: new Set(),
  guestsAllowed: false,
};

const epoch = (iso: string) => DateTime.toEpochMillis(DateTime.makeUnsafe(iso));

/** `strict`: unreadable keys refuse logins even when require mode is not known to have been on. */
export const policyOf = (state: Devices.StoreState, strict = false): RequirePolicy => {
  if (state.status === "locked") return strict || state.requireWasOn ? LOCKED : OFF;
  const doc = state.document;
  if (!doc.require) return OFF;
  return {
    enforced: true,
    locked: false,
    notValidBefore: doc.notValidBefore === null ? null : epoch(doc.notValidBefore),
    sessions: new Map(
      doc.plainSessions.map((entry) => [
        entry.id,
        {
          issuedAt: epoch(entry.issuedAt),
          expiresAt: entry.expiresAt === null ? null : epoch(entry.expiresAt),
        },
      ]),
    ),
    links: new Set(doc.plainLinks.map((entry) => entry.id)),
    guestsAllowed: doc.guestsAllowed,
  } satisfies RequirePolicy;
};

const issuedInTime = (policy: RequirePolicy, issuedAt: number) =>
  policy.notValidBefore === null || issuedAt >= policy.notValidBefore;

/**
 * A session credential. `desktopIssued`: this process issued it from the
 * desktop bootstrap secret, so it survives the switch (§17.3) even though it
 * is older than the marker; after a restart the desktop exchanges again.
 */
export const allowsSession = (
  policy: RequirePolicy,
  session: {
    readonly id: string;
    readonly subject: string;
    readonly issuedAt: number;
    readonly desktopIssued: boolean;
    readonly proofKeyThumbprint?: string | undefined;
  },
  now: number,
) => {
  if (!policy.enforced || session.desktopIssued) return true;
  if (session.subject === "cloud-connect") {
    if (policy.locked || !isTrustedOwnerKey(session.proofKeyThumbprint)) return false;
  }
  if (session.subject === DESKTOP_BOOTSTRAP_SUBJECT) {
    return issuedInTime(policy, session.issuedAt);
  }
  const entry = policy.sessions.get(session.id);
  if (entry === undefined) return false;
  if (!issuedInTime(policy, entry.issuedAt)) return false;
  return entry.expiresAt === null || entry.expiresAt > now;
};

/** A pairing link row (desktop grants never reach this check). */
export const allowsLink = (
  policy: RequirePolicy,
  link: { readonly id: string; readonly createdAt: number },
) => !policy.enforced || (policy.links.has(link.id) && issuedInTime(policy, link.createdAt));

/** Credentials with an issue time and no allow-list entry (websocket tickets). */
export const allowsIssuedAt = (policy: RequirePolicy, issuedAt: number) =>
  !policy.enforced || issuedInTime(policy, issuedAt);

/**
 * Subjects no issuer may use while require is on (A-E7a.5, A-E7a.6).
 * A `cloud-connect` grant or session is allowed only when keys are readable and bound to a
 * currently trusted owner phone key; the resulting session is accepted only inside the
 * encrypted socket (`EnvironmentAuth`).
 */
export const refusesSubject = (
  policy: RequirePolicy,
  subject: string,
  proofKeyThumbprint?: string,
) =>
  policy.enforced &&
  ((subject === "cloud-connect" && (policy.locked || !isTrustedOwnerKey(proofKeyThumbprint))) ||
    subject === "reusable-dev-token" ||
    (subject.startsWith("guest:") && !policy.guestsAllowed));

export class E2eRequire extends Context.Service<
  E2eRequire,
  {
    /** Synchronous, from memory. */
    readonly current: () => RequirePolicy;
    readonly recordSession: (
      entry: typeof Devices.PlainSession.Type,
    ) => Effect.Effect<void, Devices.DeviceStoreError>;
    readonly recordLink: (
      entry: typeof Devices.PlainLink.Type,
    ) => Effect.Effect<void, Devices.DeviceStoreError>;
  }
>()("t3/e2e/E2eRequire") {}

export const make = (active: boolean, strict = false) =>
  Effect.gen(function* () {
    const store = yield* Devices.E2eDeviceStore;
    let last: { readonly key: object; readonly policy: RequirePolicy } | undefined;
    const current = () => {
      if (!active) return OFF;
      // `state` is `Effect.sync` over the store's in-memory value: no I/O.
      const state = Effect.runSync(store.state);
      // Each committed write makes a new document, so the policy is rebuilt once per write.
      const key = state.status === "locked" ? state : state.document;
      if (last?.key !== key) last = { key, policy: policyOf(state, strict) };
      return last.policy;
    };
    return E2eRequire.of({
      current,
      recordSession: (entry) =>
        current().enforced ? store.setPlainSession(entry.id, entry) : Effect.void,
      recordLink: (entry) =>
        current().enforced ? store.setPlainLink(entry.id, entry) : Effect.void,
    });
  });

/**
 * Whether this start serves the encrypted socket and applies the require rule.
 * On unless the `e2eSocket` setting is `false`, so the two can never disagree.
 * Unreadable settings count as on, which is the default.
 */
export const e2eSocketEnabled = Effect.flatMap(ServerSettings.ServerSettingsService, (settings) =>
  settings.getSettings.pipe(
    Effect.map((current) => current.e2eSocket !== false),
    Effect.orElseSucceed(() => true),
  ),
);

/**
 * The owner wrote `e2eSocket: true`: unreadable keys refuse every login, as they did when the
 * socket was opt-in. Absent, and when the settings cannot be read, it is not: only what the
 * owner chose may lock them out.
 */
export const e2eRequireStrict = Effect.flatMap(ServerSettings.ServerSettingsService, (settings) =>
  settings.getSettings.pipe(
    Effect.map((current) => current.e2eSocket === true),
    Effect.orElseSucceed(() => false),
  ),
);

/**
 * Marks a descriptor on its way to a client with `e2eSession` while the socket is served, which
 * is how a client learns its login can ride the encrypted socket (`E2eSessionLogin`). Off, the
 * descriptor is returned untouched, as an older server sends it.
 */
export const sessionCapability = Effect.map(
  e2eSocketEnabled,
  (enabled) =>
    <D extends { readonly capabilities: object }>(descriptor: D): D =>
      enabled
        ? { ...descriptor, capabilities: { ...descriptor.capabilities, e2eSession: true } }
        : descriptor,
);

/** Active unless the `e2eSocket` setting is `false` at start; strict only when it is `true`. */
export const layer = Layer.effect(
  E2eRequire,
  Effect.flatMap(Effect.all([e2eSocketEnabled, e2eRequireStrict]), ([active, strict]) =>
    make(active, strict),
  ),
);

/** Tests: always active, with the default (not strict) reading of unreadable keys. */
export const layerActive = Layer.effect(E2eRequire, make(true));

/** Read the rule where `E2eRequire` may be absent (tests, CLI processes): absent is off. */
export const currentOf = (service: { readonly current: () => RequirePolicy } | undefined) =>
  service === undefined ? OFF : service.current();
