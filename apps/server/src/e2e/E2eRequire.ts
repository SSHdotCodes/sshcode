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
 * Dark: the rule is active only while the `e2eSocket` server setting is on
 * (read once at start, like the socket route). Off, `current()` is always
 * `off` and nothing is recorded.
 */
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as Devices from "./E2eDeviceStore.ts";
import * as ServerSettings from "../serverSettings.ts";

export const DESKTOP_BOOTSTRAP_SUBJECT = "desktop-bootstrap";

export interface RequirePolicy {
  readonly enforced: boolean;
  /** Epoch ms; credentials issued earlier are refused. */
  readonly notValidBefore: number | null;
  /** Allow-listed session ids and their expiry (epoch ms, null = none). */
  readonly sessions: ReadonlyMap<string, number | null>;
  readonly links: ReadonlySet<string>;
  readonly guestsAllowed: boolean;
}

export const OFF: RequirePolicy = {
  enforced: false,
  notValidBefore: null,
  sessions: new Map(),
  links: new Set(),
  guestsAllowed: true,
};

const LOCKED: RequirePolicy = {
  enforced: true,
  notValidBefore: null,
  sessions: new Map(),
  links: new Set(),
  guestsAllowed: false,
};

const epoch = (iso: string) => DateTime.toEpochMillis(DateTime.makeUnsafe(iso));

export const policyOf = (state: Devices.StoreState): RequirePolicy => {
  if (state.status === "locked") return LOCKED;
  const doc = state.document;
  if (!doc.require) return OFF;
  return {
    enforced: true,
    notValidBefore: doc.notValidBefore === null ? null : epoch(doc.notValidBefore),
    sessions: new Map(
      doc.plainSessions.map((entry) => [
        entry.id,
        entry.expiresAt === null ? null : epoch(entry.expiresAt),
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
  },
  now: number,
) => {
  if (!policy.enforced || session.desktopIssued) return true;
  if (!issuedInTime(policy, session.issuedAt)) return false;
  if (session.subject === DESKTOP_BOOTSTRAP_SUBJECT) return true;
  if (!policy.sessions.has(session.id)) return false;
  const expiresAt = policy.sessions.get(session.id);
  return expiresAt === null || expiresAt === undefined || expiresAt > now;
};

/** A pairing link row (desktop grants never reach this check). */
export const allowsLink = (
  policy: RequirePolicy,
  link: { readonly id: string; readonly createdAt: number },
) => !policy.enforced || (policy.links.has(link.id) && issuedInTime(policy, link.createdAt));

/** Credentials with an issue time and no allow-list entry (websocket tickets). */
export const allowsIssuedAt = (policy: RequirePolicy, issuedAt: number) =>
  !policy.enforced || issuedInTime(policy, issuedAt);

/** Subjects no plaintext issuer may use while require is on (A-E7a.5, A-E7a.6). */
export const refusesSubject = (policy: RequirePolicy, subject: string) =>
  policy.enforced &&
  (subject === "cloud-connect" ||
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

export const make = (active: boolean) =>
  Effect.gen(function* () {
    const store = yield* Devices.E2eDeviceStore;
    let last: { readonly key: object; readonly policy: RequirePolicy } | undefined;
    const current = () => {
      if (!active) return OFF;
      // `state` is `Effect.sync` over the store's in-memory value: no I/O.
      const state = Effect.runSync(store.state);
      // Each committed write makes a new document, so the policy is rebuilt once per write.
      const key = state.status === "locked" ? state : state.document;
      if (last?.key !== key) last = { key, policy: policyOf(state) };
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

/** Same reading as the socket route's `e2eSocketEnabled` (not imported: it would cycle). */
const e2eSocketEnabled = Effect.flatMap(ServerSettings.ServerSettingsService, (settings) =>
  settings.getSettings.pipe(
    Effect.map((current) => current.e2eSocket === true),
    Effect.orElseSucceed(() => false),
  ),
);

/** Active only while the `e2eSocket` setting is on at start. */
export const layer = Layer.effect(
  E2eRequire,
  Effect.flatMap(e2eSocketEnabled, (active) => make(active)),
);

/** Tests: always active. */
export const layerActive = Layer.effect(E2eRequire, make(true));

/** Read the rule where `E2eRequire` may be absent (tests, CLI processes): absent is off. */
export const currentOf = (service: { readonly current: () => RequirePolicy } | undefined) =>
  service === undefined ? OFF : service.current();
