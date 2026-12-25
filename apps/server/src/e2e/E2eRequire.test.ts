/**
 * Require mode and the switch (design v3 §17.2-§17.4, amendments A-E7a).
 * Each test names the attack or bug it covers. Servers run on real files in a
 * temporary directory, so "restart" builds the same stores again.
 */
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AuthAdministrativeScopes,
  AuthOwnerConnectScopes,
  ServerSettingsError,
} from "@t3tools/contracts";
import { nodeNoisePrimitives } from "@t3tools/shared/e2e/node";
import { NoiseIdentity } from "@t3tools/shared/e2e/noise";
import { expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as OwnerSession from "../auth/OwnerSession.ts";
import * as PairingGrantStore from "../auth/PairingGrantStore.ts";
import { resolveReusableDevAuth } from "../auth/ReusableDevAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as OwnerKeys from "../auth/TrustedOwnerKeys.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { isDirectOwnerProof, requestProvenance } from "../requestProvenance.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Devices from "./E2eDeviceStore.ts";
import * as E2eRequire from "./E2eRequire.ts";
import * as E2eRequireSwitch from "./E2eRequireSwitch.ts";

const DEV_TOKEN = "reusable-dev-auth-token-that-is-long-enough";
const DESKTOP_TOKEN = "desktop-bootstrap-token";
const metadata = { deviceType: "desktop" as const, os: "macOS", browser: "Chrome" };

type ServerOptions = {
  /** An older build or another process: no require rule, no switch. */
  readonly older?: boolean;
  readonly devToken?: boolean;
  /** The server's settings file, read as the shipped server reads it. Absent: always active. */
  readonly settings?: Parameters<typeof ServerSettings.layerTest>[0];
};

const serverLayer = Effect.fn("serverLayer")(function* (baseDir: string, options: ServerOptions) {
  const devUrl = options.devToken ? new URL("http://127.0.0.1:5173") : undefined;
  const paths = yield* ServerConfig.deriveServerPaths(baseDir, devUrl, {
    baseDirIsExplicit: true,
  });
  yield* ServerConfig.ensureServerDirectories(paths);
  const config = Layer.effect(
    ServerConfig.ServerConfig,
    Effect.gen(function* () {
      const current = yield* ServerConfig.ServerConfig;
      return {
        ...current,
        ...paths,
        baseDir,
        mode: "web" as const,
        desktopBootstrapToken: DESKTOP_TOKEN,
        ...(devUrl ? { devUrl, devAuthToken: Redacted.make(DEV_TOKEN) } : {}),
      };
    }),
  ).pipe(Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-e2e-require-" })));
  const storage = Layer.mergeAll(
    ServerSecretStore.layer,
    SqlitePersistence.layerFromPath(paths.dbPath),
  ).pipe(Layer.provideMerge(config));
  const devices = Devices.layer.pipe(Layer.provideMerge(storage));
  const rule = options.older
    ? Layer.empty
    : options.settings
      ? E2eRequire.layer
      : E2eRequire.layerActive;
  const auth = EnvironmentAuth.layer.pipe(
    Layer.provideMerge(rule),
    Layer.provide(ServerEnvironment.layerIdentity),
    Layer.provideMerge(ServerSettings.layerTest(options.settings ?? {})),
    Layer.provideMerge(devices),
  );
  return auth;
});

/** Runs `body` against a fresh build of the server on `baseDir`. */
/** Runs `body` against a fresh build of this build's server (switch included) on `baseDir`. */
const onServer = <A, E, R>(baseDir: string, options: ServerOptions, body: Effect.Effect<A, E, R>) =>
  Effect.flatMap(serverLayer(baseDir, options), (layer) =>
    body.pipe(
      Effect.provide(E2eRequireSwitch.layer.pipe(Layer.provideMerge(layer))),
      Effect.scoped,
    ),
  );

/** The same stores without the switch: a crashed start, another process, or an older build. */
const onBare = <A, E, R>(baseDir: string, options: ServerOptions, body: Effect.Effect<A, E, R>) =>
  Effect.flatMap(serverLayer(baseDir, options), (layer) =>
    body.pipe(Effect.provide(layer), Effect.scoped),
  );

const tempDir = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.makeTempDirectoryScoped({ prefix: "t3-e2e-require-" });
});

const newDeviceKey = () => {
  const identity = new NoiseIdentity(nodeNoisePrimitives, nodeNoisePrimitives.randomBytes(32));
  const key = Uint8Array.from(identity.publicKey());
  identity.close();
  return key;
};

const enroll = (label: string) =>
  Effect.gen(function* () {
    const store = yield* Devices.E2eDeviceStore;
    return yield* store.addDevice(
      newDeviceKey(),
      { label, kind: "ios", enrolledVia: "qr" },
      { hasLiveGrant: () => false },
    );
  });

const documentOf = Effect.gen(function* () {
  const state = yield* (yield* Devices.E2eDeviceStore).state;
  if (state.status === "locked") return yield* Effect.die("store locked");
  return state.document;
});

const verifies = (token: string) =>
  Effect.gen(function* () {
    const sessions = yield* SessionStore.SessionStore;
    return Exit.isSuccess(yield* sessions.verify(token).pipe(Effect.exit));
  });

const plainSession = Effect.gen(function* () {
  const sessions = yield* SessionStore.SessionStore;
  return yield* sessions.issue({
    subject: "browser",
    client: { label: "Old browser", deviceType: "desktop" },
  });
});

const switchOn = Effect.gen(function* () {
  const device = yield* enroll("iPhone");
  yield* (yield* E2eRequireSwitch.E2eRequireSwitch).setRequire(true);
  return device;
});

it.layer(NodeServices.layer)("E2E require mode", (it) => {
  it.effect(
    "starts off, refuses turning on without a verified encrypted device or phone, and turns on only explicitly",
    () =>
      Effect.gen(function* () {
        const dir = yield* tempDir;
        yield* onServer(
          dir,
          {},
          Effect.gen(function* () {
            const toggle = yield* E2eRequireSwitch.E2eRequireSwitch;
            expect((yield* documentOf).require).toBe(false);
            expect(yield* toggle.canEnable).toBe(false);
            const refused = yield* Effect.flip(toggle.setRequire(true));
            expect(refused.reason).toBe("no-encrypted-client");
            expect((yield* documentOf).require).toBe(false);

            // Enrolling alone does not turn require mode on automatically.
            yield* enroll("iPhone");
            expect((yield* documentOf).require).toBe(false);
            expect((yield* documentOf).requireOnAt).toBeNull();
            expect(yield* toggle.canEnable).toBe(true);

            // Explicit owner action turns it on and revokes existing sessions.
            yield* toggle.setRequire(true);
            const doc = yield* documentOf;
            expect(doc.require).toBe(true);
            expect(doc.requireOnAt).not.toBeNull();
            expect(doc.notValidBefore).toBe(doc.requireOnAt);
            expect(doc.revokedAt).not.toBeNull();
          }),
        );
      }),
  );

  it.effect("stays off across restarts even with enrolled devices", () =>
    Effect.gen(function* () {
      const dir = yield* tempDir;
      yield* onServer(dir, {}, enroll("iPhone"));
      yield* onServer(
        dir,
        {},
        Effect.gen(function* () {
          expect((yield* documentOf).require).toBe(false);
          expect((yield* documentOf).requireOnAt).toBeNull();
        }),
      );
    }),
  );

  it.effect("turning off works and enrolling another device does not turn it back on", () =>
    Effect.gen(function* () {
      const dir = yield* tempDir;
      yield* onServer(
        dir,
        {},
        Effect.gen(function* () {
          const toggle = yield* E2eRequireSwitch.E2eRequireSwitch;
          yield* switchOn;
          const requireOnAt = (yield* documentOf).requireOnAt;
          yield* toggle.setRequire(false);
          yield* enroll("iPad");
          const doc = yield* documentOf;
          expect(doc.require).toBe(false);
          expect(doc.requireOnAt).toBe(requireOnAt);
        }),
      );
    }),
  );

  it.effect("reset clears devices and always leaves require mode off", () =>
    Effect.gen(function* () {
      const dir = yield* tempDir;
      yield* onServer(
        dir,
        {},
        Effect.gen(function* () {
          const toggle = yield* E2eRequireSwitch.E2eRequireSwitch;
          yield* switchOn;
          yield* toggle.reset;
          const doc = yield* documentOf;
          expect(doc.require).toBe(false);
          expect(doc.devices).toEqual([]);
          expect(yield* toggle.canEnable).toBe(false);
        }),
      );
    }),
  );

  it.effect("a crash after step 1 is enforced at once and cleaned at the next start", () =>
    Effect.gen(function* () {
      const dir = yield* tempDir;
      const old = yield* onBare(
        dir,
        {},
        Effect.gen(function* () {
          const session = yield* plainSession;
          const at = DateTime.formatIso(yield* DateTime.now);
          // Step 1 written, then the process died before revoking anything.
          yield* (yield* Devices.E2eDeviceStore).updatePolicy(() => ({
            require: true,
            requireOnAt: at,
            revokedAt: null,
            notValidBefore: at,
            plainSessions: [],
            plainLinks: [],
          }));
          expect(yield* verifies(session.token)).toBe(false);
          return session;
        }),
      );
      yield* onServer(
        dir,
        {},
        Effect.gen(function* () {
          const sessions = yield* SessionStore.SessionStore;
          const active = yield* sessions.listActive();
          expect(active.some((entry) => entry.sessionId === old.sessionId)).toBe(false);
          expect((yield* documentOf).revokedAt).not.toBeNull();
        }),
      );
    }),
  );

  it.effect("a session another process writes to the database under require is refused", () =>
    Effect.gen(function* () {
      const dir = yield* tempDir;
      yield* onServer(dir, {}, switchOn);
      // Same database and signing key, no allow-list entry: a direct insert.
      const inserted = yield* onBare(dir, { older: true }, plainSession);
      yield* onServer(
        dir,
        {},
        Effect.gen(function* () {
          expect(yield* verifies(inserted.token)).toBe(false);
        }),
      );
    }),
  );

  it.effect("a session an older build made during a rollback is refused after roll-forward", () =>
    Effect.gen(function* () {
      const dir = yield* tempDir;
      yield* onServer(dir, {}, switchOn);
      // The older build ignores e2e-* and pairs a browser.
      const rolledBack = yield* onBare(
        dir,
        { older: true },
        Effect.gen(function* () {
          const auth = yield* EnvironmentAuth.EnvironmentAuth;
          const link = yield* auth.createPairingLink({ subject: "one-time-token" });
          const pending = yield* auth.createPairingLink({ subject: "one-time-token" });
          const session = yield* auth.exchangeBootstrapCredentialForAccessToken(
            link.credential,
            undefined,
            metadata,
          );
          return { token: session.access_token, pending: pending.credential };
        }),
      );
      yield* onServer(
        dir,
        {},
        Effect.gen(function* () {
          expect(yield* verifies(rolledBack.token)).toBe(false);
          const auth = yield* EnvironmentAuth.EnvironmentAuth;
          const exchanged = yield* auth
            .exchangeBootstrapCredentialForAccessToken(rolledBack.pending, undefined, metadata)
            .pipe(Effect.exit);
          expect(Exit.isFailure(exchanged)).toBe(true);
        }),
      );
    }),
  );

  it.effect("a restored database with the revoked rows un-revoked is still refused", () =>
    Effect.gen(function* () {
      const dir = yield* tempDir;
      const before = yield* onServer(
        dir,
        {},
        Effect.gen(function* () {
          const session = yield* plainSession;
          yield* switchOn;
          expect(yield* verifies(session.token)).toBe(false);
          const sql = yield* SqlClient.SqlClient;
          yield* sql`UPDATE auth_sessions SET revoked_at = NULL`;
          return session;
        }),
      );
      yield* onServer(
        dir,
        {},
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`UPDATE auth_sessions SET revoked_at = NULL`;
          expect(yield* verifies(before.token)).toBe(false);
        }),
      );
    }),
  );

  it.effect(
    "the reusable dev token, as bearer, cookie or grant after a restart, is refused and makes no row",
    () =>
      Effect.gen(function* () {
        const dir = yield* tempDir;
        // The token is configured only after the switch, so no revoked dev row exists yet.
        yield* onServer(dir, {}, switchOn);
        yield* onServer(
          dir,
          { devToken: true },
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const rows = yield* sql<{
              readonly id: string;
            }>`SELECT session_id AS id FROM auth_sessions WHERE session_id LIKE 'dev-auth-%' AND revoked_at IS NULL`;
            expect(rows).toEqual([]);
            expect(yield* verifies(DEV_TOKEN)).toBe(false);
            const auth = yield* EnvironmentAuth.EnvironmentAuth;
            const dev = resolveReusableDevAuth({
              mode: "web",
              devUrl: new URL("http://127.0.0.1:5173"),
              devAuthToken: Redacted.make(DEV_TOKEN),
            });
            const asCookie = yield* auth
              .authenticateHttpRequest({
                cookies: { [dev!.cookieName]: DEV_TOKEN },
                headers: {},
              } as never)
              .pipe(Effect.exit);
            expect(Exit.isFailure(asCookie)).toBe(true);
            const asBearer = yield* auth
              .authenticateHttpRequest({
                cookies: {},
                headers: { authorization: `Bearer ${DEV_TOKEN}` },
              } as never)
              .pipe(Effect.exit);
            expect(Exit.isFailure(asBearer)).toBe(true);
            const grant = yield* auth
              .exchangeBootstrapCredentialForAccessToken(DEV_TOKEN, undefined, metadata)
              .pipe(Effect.exit);
            expect(Exit.isFailure(grant)).toBe(true);
            const browser = yield* auth.createBrowserSession(DEV_TOKEN, metadata).pipe(Effect.exit);
            expect(Exit.isFailure(browser)).toBe(true);
          }),
        );
      }),
  );

  it.effect("a cloud-connect grant is refused with the declared invalid credential", () =>
    Effect.gen(function* () {
      const dir = yield* tempDir;
      yield* onServer(dir, {}, switchOn);
      // A relay-minted link written by another process, even if somehow allow-listed.
      const minted = yield* onBare(
        dir,
        { older: true },
        Effect.gen(function* () {
          const auth = yield* EnvironmentAuth.EnvironmentAuth;
          return yield* auth.createPairingLink({ subject: "cloud-connect" });
        }),
      );
      yield* onServer(
        dir,
        {},
        Effect.gen(function* () {
          const store = yield* Devices.E2eDeviceStore;
          yield* store.setPlainLink(minted.id, {
            id: minted.id,
            subject: "cloud-connect",
            issuedAt: DateTime.formatIso(minted.createdAt),
            expiresAt: DateTime.formatIso(minted.expiresAt),
          });
          const auth = yield* EnvironmentAuth.EnvironmentAuth;
          const error = yield* Effect.flip(
            auth.exchangeBootstrapCredentialForAccessToken(minted.credential, undefined, metadata),
          );
          expect(error._tag).toBe("ServerAuthInvalidCredentialError");
          // And no plaintext issuer can make one under require (the mint route's link).
          const issued = yield* auth
            .createPairingLink({ subject: "cloud-connect" })
            .pipe(Effect.exit);
          expect(Exit.isFailure(issued)).toBe(true);
          const links = yield* (yield* PairingGrantStore.PairingGrantStore).listActive();
          expect(links.filter((link) => link.subject === "cloud-connect")).toEqual([]);
        }),
      );
    }),
  );

  // TestClock never advances here: the stream must end with no time passing (well inside 1 s).
  it.effect("a live stream of a revoked session ends at the switch, with no time passing", () =>
    Effect.gen(function* () {
      const dir = yield* tempDir;
      yield* onServer(
        dir,
        {},
        Effect.gen(function* () {
          const sessions = yield* SessionStore.SessionStore;
          const held = yield* plainSession;
          const stream = yield* sessions.awaitInvalidation(held.sessionId).pipe(Effect.forkChild);
          yield* switchOn;
          const ended = yield* Fiber.join(stream).pipe(Effect.exit);
          expect(Exit.isSuccess(ended)).toBe(true);
        }),
      );
    }),
  );

  it.effect("guest sessions and guest links are revoked at the switch", () =>
    Effect.gen(function* () {
      const dir = yield* tempDir;
      yield* onServer(
        dir,
        {},
        Effect.gen(function* () {
          const sessions = yield* SessionStore.SessionStore;
          const auth = yield* EnvironmentAuth.EnvironmentAuth;
          const guest = yield* sessions.issue({ subject: "guest:share-1" });
          yield* auth.createPairingLink({ subject: "guest:share-1" });
          yield* switchOn;
          expect(yield* verifies(guest.token)).toBe(false);
          const active = yield* sessions.listActive();
          expect(active.some((entry) => entry.subject.startsWith("guest:"))).toBe(false);
          const links = yield* (yield* PairingGrantStore.PairingGrantStore).listActive();
          expect(links).toEqual([]);
          // guestsAllowed off: no guest credential can be made.
          const again = yield* sessions.issue({ subject: "guest:share-1" }).pipe(Effect.exit);
          expect(Exit.isFailure(again)).toBe(true);
        }),
      );
    }),
  );

  it.effect("the switch also ends sign-ins and links that a newer build saved", () =>
    Effect.gen(function* () {
      const dir = yield* tempDir;
      yield* onServer(
        dir,
        {},
        Effect.gen(function* () {
          const auth = yield* EnvironmentAuth.EnvironmentAuth;
          const sql = yield* SqlClient.SqlClient;
          yield* plainSession;
          yield* auth.createPairingLink({ subject: "one-time-token" });
          const newer = `["orchestration:read","a-scope-of-a-newer-build"]`;
          yield* sql`UPDATE auth_sessions SET scopes = ${newer}`;
          yield* sql`UPDATE auth_pairing_links SET scopes = ${newer}`;
          yield* switchOn;
          expect((yield* documentOf).revokedAt).not.toBeNull();
          expect(
            yield* sql`
              SELECT session_id FROM auth_sessions WHERE revoked_at IS NULL
              UNION ALL SELECT id FROM auth_pairing_links WHERE revoked_at IS NULL
            `,
          ).toEqual([]);
        }),
      );
    }),
  );

  it.effect(
    "an owner pairing link under require yields an allow-listed session that keeps working",
    () =>
      Effect.gen(function* () {
        const dir = yield* tempDir;
        const paired = yield* onServer(
          dir,
          {},
          Effect.gen(function* () {
            yield* switchOn;
            const auth = yield* EnvironmentAuth.EnvironmentAuth;
            const link = yield* auth.createPairingLink({
              subject: "one-time-token",
              label: "t3 pair",
              scopes: AuthAdministrativeScopes,
            });
            expect((yield* documentOf).plainLinks.map((entry) => entry.id)).toContain(link.id);
            const session = yield* auth.exchangeBootstrapCredentialForAccessToken(
              link.credential,
              undefined,
              metadata,
            );
            const verified = yield* (yield* SessionStore.SessionStore).verify(session.access_token);
            expect((yield* documentOf).plainSessions.map((entry) => entry.id)).toContain(
              verified.sessionId,
            );
            return session.access_token;
          }),
        );
        yield* onServer(
          dir,
          {},
          Effect.gen(function* () {
            expect(yield* verifies(paired)).toBe(true);
          }),
        );
      }),
  );

  it.effect(
    "the desktop app's session survives the switch; a ticket minted before it does not",
    () =>
      Effect.gen(function* () {
        const dir = yield* tempDir;
        yield* onServer(
          dir,
          {},
          Effect.gen(function* () {
            const auth = yield* EnvironmentAuth.EnvironmentAuth;
            const sessions = yield* SessionStore.SessionStore;
            const desktop = yield* auth.exchangeBootstrapCredentialForAccessToken(
              DESKTOP_TOKEN,
              undefined,
              metadata,
            );
            const verified = yield* sessions.verify(desktop.access_token);
            const ticket = yield* sessions.issueWebSocketToken(verified.sessionId);
            yield* TestClock.adjust("1 second");
            yield* switchOn;
            expect(yield* verifies(desktop.access_token)).toBe(true);
            const refused = yield* sessions.verifyWebSocketToken(ticket.token).pipe(Effect.exit);
            expect(Exit.isFailure(refused)).toBe(true);
            const fresh = yield* sessions.issueWebSocketToken(verified.sessionId);
            expect((yield* sessions.verifyWebSocketToken(fresh.token)).sessionId).toBe(
              verified.sessionId,
            );
          }),
        );
      }),
  );

  it.effect("pairingCredential from an admin browser session under require is refused", () =>
    Effect.gen(function* () {
      const dir = yield* tempDir;
      yield* onServer(
        dir,
        {},
        Effect.gen(function* () {
          yield* switchOn;
          const auth = yield* EnvironmentAuth.EnvironmentAuth;
          const refused = yield* auth.issuePairingCredential({}).pipe(Effect.exit);
          expect(Exit.isFailure(refused)).toBe(true);
          const owner = yield* auth
            .issuePairingCredential({})
            .pipe(
              Effect.provideService(OwnerSession.OwnerSession, { source: "desktop-bootstrap" }),
            );
          expect((yield* documentOf).plainLinks.map((entry) => entry.id)).toContain(owner.id);
        }),
      );
    }),
  );

  it.effect("require off: nothing is refused or recorded (today's behavior)", () =>
    Effect.gen(function* () {
      const dir = yield* tempDir;
      yield* onServer(
        dir,
        {},
        Effect.gen(function* () {
          const session = yield* plainSession;
          expect(yield* verifies(session.token)).toBe(true);
          const auth = yield* EnvironmentAuth.EnvironmentAuth;
          yield* auth.issuePairingCredential({});
          yield* auth.createPairingLink({ subject: "cloud-connect" });
          const doc = yield* documentOf;
          expect(doc.plainSessions).toEqual([]);
          expect(doc.plainLinks).toEqual([]);
        }),
      );
    }),
  );

  it.effect("reset forgets paired owner phones and refuses the old phone's proof", () =>
    Effect.gen(function* () {
      const dir = yield* tempDir;
      yield* Effect.addFinalizer(() => Effect.sync(OwnerKeys.resetTrustedOwnerKeysForTest));
      const phoneKey = "phone-key-thumbprint-reset-1111111111111111";
      const phoneSession = {
        subject: "cloud-connect" as const,
        method: "dpop-access-token" as const,
        scopes: AuthOwnerConnectScopes,
        proofKeyThumbprint: phoneKey,
      };
      const relayRoute = requestProvenance({
        headers: { host: "relay.example", "x-forwarded-for": "203.0.113.10" },
        hostname: "relay.example",
        remoteAddress: "127.0.0.1",
        protocol: "https:",
      });
      yield* onServer(
        dir,
        {},
        Effect.gen(function* () {
          const config = yield* ServerConfig.ServerConfig;
          OwnerKeys.loadTrustedOwnerKeys(OwnerKeys.trustedOwnerKeysFile(config.stateDir));
          const toggle = yield* E2eRequireSwitch.E2eRequireSwitch;

          // Pair a phone through the normal claim path with require mode off, then reset.
          const { code } = OwnerKeys.startOwnerPhonePairing();
          expect(
            OwnerKeys.claimOwnerPhonePairing(
              phoneKey,
              OwnerKeys.ownerPhonePairingProof(code, phoneKey),
            ),
          ).toBe("trusted");
          const openPairing = OwnerKeys.startOwnerPhonePairing();
          expect(OwnerKeys.listOwnerKeys().map((k) => k.thumbprint)).toEqual([phoneKey]);
          expect(isDirectOwnerProof(phoneSession, relayRoute, { encrypted: true })).toBe(true);

          let removed = false;
          yield* Effect.forkChild(
            OwnerKeys.ownerKeyRemoved(phoneKey).pipe(
              Effect.tap(() => Effect.sync(() => (removed = true))),
            ),
          );
          yield* Effect.yieldNow;
          yield* toggle.reset;
          yield* Effect.yieldNow;
          expect(removed).toBe(true);

          expect(OwnerKeys.listOwnerKeys()).toEqual([]);
          expect(OwnerKeys.isTrustedOwnerKey(phoneKey)).toBe(false);
          expect(isDirectOwnerProof(phoneSession, relayRoute, { encrypted: true })).toBe(false);
          expect(
            OwnerKeys.claimOwnerPhonePairing(
              phoneKey,
              OwnerKeys.ownerPhonePairingProof(openPairing.code, phoneKey),
            ),
          ).toBe("no-code");

          // Same with require mode on and already revoked: reset must still forget the phone.
          yield* switchOn;
          const second = OwnerKeys.startOwnerPhonePairing();
          expect(
            OwnerKeys.claimOwnerPhonePairing(
              phoneKey,
              OwnerKeys.ownerPhonePairingProof(second.code, phoneKey),
            ),
          ).toBe("trusted");
          expect(isDirectOwnerProof(phoneSession, relayRoute, { encrypted: true })).toBe(true);
          yield* toggle.reset;
          expect(OwnerKeys.listOwnerKeys()).toEqual([]);
          expect(isDirectOwnerProof(phoneSession, relayRoute, { encrypted: true })).toBe(false);
        }),
      );
    }),
  );

  it.effect(
    "turning require mode on preserves the trusted owner phone while cancelling open pairing codes",
    () =>
      Effect.gen(function* () {
        const dir = yield* tempDir;
        yield* Effect.addFinalizer(() => Effect.sync(OwnerKeys.resetTrustedOwnerKeysForTest));
        const phoneKey = "phone-key-thumbprint-preserve-222222222222";
        const phoneSession = {
          subject: "cloud-connect" as const,
          method: "dpop-access-token" as const,
          scopes: AuthOwnerConnectScopes,
          proofKeyThumbprint: phoneKey,
        };
        const relayRoute = requestProvenance({
          headers: { host: "relay.example", "x-forwarded-for": "203.0.113.10" },
          hostname: "relay.example",
          remoteAddress: "127.0.0.1",
          protocol: "https:",
        });
        yield* onServer(
          dir,
          {},
          Effect.gen(function* () {
            const config = yield* ServerConfig.ServerConfig;
            OwnerKeys.loadTrustedOwnerKeys(OwnerKeys.trustedOwnerKeysFile(config.stateDir));
            const { code } = OwnerKeys.startOwnerPhonePairing();
            expect(
              OwnerKeys.claimOwnerPhonePairing(
                phoneKey,
                OwnerKeys.ownerPhonePairingProof(code, phoneKey),
              ),
            ).toBe("trusted");
            const openCode = OwnerKeys.startOwnerPhonePairing();
            expect(isDirectOwnerProof(phoneSession, relayRoute, { encrypted: true })).toBe(true);

            // Turning require on with only a trusted phone (no enrolled E2E device) succeeds
            // and preserves the trusted phone while cancelling any open pairing code.
            const toggle = yield* E2eRequireSwitch.E2eRequireSwitch;
            expect(yield* toggle.canEnable).toBe(true);
            yield* toggle.setRequire(true);
            expect(OwnerKeys.listOwnerKeys().map((k) => k.thumbprint)).toEqual([phoneKey]);
            expect(OwnerKeys.isTrustedOwnerKey(phoneKey)).toBe(true);
            expect(isDirectOwnerProof(phoneSession, relayRoute, { encrypted: true })).toBe(true);
            expect(
              OwnerKeys.claimOwnerPhonePairing(
                phoneKey,
                OwnerKeys.ownerPhonePairingProof(openCode.code, phoneKey),
              ),
            ).toBe("no-code");

            // Turning require off and back on still preserves the trusted phone.
            yield* toggle.setRequire(false);
            yield* toggle.setRequire(true);
            expect(OwnerKeys.listOwnerKeys().map((k) => k.thumbprint)).toEqual([phoneKey]);
            expect(isDirectOwnerProof(phoneSession, relayRoute, { encrypted: true })).toBe(true);
          }),
        );
      }),
  );
});

// Gate 2 of end-to-end by default. The rule and the socket must switch together: a mounted
// socket whose `pinned` turns require on, with the rule still inactive, would enforce nothing.
// And the rule follows require mode only (security review F3): keys that cannot be read refuse
// logins where require mode was on, or where the owner wrote `e2eSocket: true`; never by default.
it.effect("unreadable keys refuse logins only where require mode was on or the owner said so", () =>
  Effect.gen(function* () {
    const enforcedWith = (
      settings: Parameters<typeof ServerSettings.layerTest>[0],
      requireWasOn: boolean,
    ) =>
      Effect.gen(function* () {
        const rule = yield* E2eRequire.E2eRequire;
        return rule.current().enforced;
      }).pipe(
        Effect.provide(
          E2eRequire.layer.pipe(
            Layer.provide(ServerSettings.layerTest(settings)),
            Layer.provide(
              Layer.mock(Devices.E2eDeviceStore)({
                state: Effect.succeed({
                  status: "locked",
                  require: true,
                  requireWasOn,
                  notice: "locked",
                }),
              }),
            ),
          ),
        ),
      );
    // Require mode was on: the lock holds whatever the default is.
    expect(yield* enforcedWith({}, true)).toBe(true);
    expect(yield* enforcedWith({ e2eSocket: true }, true)).toBe(true);
    // Never on, or unknown: only the explicit strict setting refuses.
    expect(yield* enforcedWith({}, false)).toBe(false);
    expect(yield* enforcedWith({ e2eSocket: true }, false)).toBe(true);
    // Off is off.
    expect(yield* enforcedWith({ e2eSocket: false }, true)).toBe(false);
    expect(yield* enforcedWith({ e2eSocket: false }, false)).toBe(false);
  }),
);

it.effect("settings that cannot be read serve the socket and lock nobody out", () =>
  Effect.gen(function* () {
    const unreadable = Layer.mock(ServerSettings.ServerSettingsService)({
      getSettings: Effect.fail(
        new ServerSettingsError({ settingsPath: "settings.json", operation: "normalize" }),
      ),
    });
    expect(yield* E2eRequire.e2eSocketEnabled.pipe(Effect.provide(unreadable))).toBe(true);
    expect(yield* E2eRequire.e2eRequireStrict.pipe(Effect.provide(unreadable))).toBe(false);
  }),
);

/** Damages the server's static key file the way a torn write leaves it. */
const tearStaticKey = (baseDir: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const paths = yield* ServerConfig.deriveServerPaths(baseDir, undefined, {
      baseDirIsExplicit: true,
    });
    yield* fs.writeFile(`${paths.secretsDir}/e2e-static-x25519.bin`, new Uint8Array(7));
  });

it.layer(NodeServices.layer)("the server key in pairing links", (it) => {
  it.effect(
    "a pairing credential carries the key the encrypted socket answers with, for the link's `sk`",
    () =>
      Effect.gen(function* () {
        // What first contact rests on: a device that scans the Mac's code checks T3 Connect's
        // first encrypted connection against this key, so it must be the socket's own.
        const dir = yield* tempDir;
        yield* onServer(
          dir,
          {},
          Effect.gen(function* () {
            const store = yield* Devices.E2eDeviceStore;
            const socketKey = yield* store.withIdentity((identity) =>
              Buffer.from(identity.publicKey()).toString("base64url"),
            );
            const auth = yield* EnvironmentAuth.EnvironmentAuth;
            const issued = yield* auth.issuePairingCredential({});
            const startup = yield* auth.issueStartupPairingCredential();
            expect(issued.e2eServerKey).toBe(socketKey);
            expect(startup.e2eServerKey).toBe(socketKey);
            expect(socketKey).toMatch(/^[A-Za-z0-9_-]{43}$/);
            // The startup link printed for `sshcode serve` and the desktop app carries it too.
            const startupUrl = new URL(yield* auth.issueStartupPairingUrl("http://127.0.0.1:3773"));
            expect(new URLSearchParams(startupUrl.hash.slice(1)).get("sk")).toBe(socketKey);
          }),
        );
      }),
  );

  it.effect("a locked key store issues the credential without a key, as before", () =>
    Effect.gen(function* () {
      // A key this server cannot answer with would stop every device that paired with it.
      const dir = yield* tempDir;
      yield* onServer(dir, { settings: {} }, Effect.void);
      yield* tearStaticKey(dir);
      yield* onServer(
        dir,
        { settings: {} },
        Effect.gen(function* () {
          expect(yield* (yield* Devices.E2eDeviceStore).state).toMatchObject({ status: "locked" });
          const issued = yield* (yield* EnvironmentAuth.EnvironmentAuth).issuePairingCredential({});
          expect(issued.credential).toBeTruthy();
          expect(issued).not.toHaveProperty("e2eServerKey");
        }),
      );
    }),
  );
});

it.layer(NodeServices.layer)("E2E require mode and damaged keys", (it) => {
  it.effect("a torn key file locks nobody out of a server that never had require mode on", () =>
    // Bug covered (security review F3): with the socket served by default, a torn write of the
    // key file refused every login and every T3 Connect connection on every install.
    Effect.gen(function* () {
      const dir = yield* tempDir;
      const token = yield* onServer(
        dir,
        { settings: {} },
        Effect.map(plainSession, (session) => session.token),
      );
      yield* tearStaticKey(dir);
      yield* onServer(
        dir,
        { settings: {} },
        Effect.gen(function* () {
          const store = yield* Devices.E2eDeviceStore;
          expect(yield* store.state).toMatchObject({ status: "locked", requireWasOn: false });
          expect(yield* verifies(token)).toBe(true);
          const auth = yield* EnvironmentAuth.EnvironmentAuth;
          // T3 Connect's own login, the first thing require mode refuses.
          yield* auth.createPairingLink({ subject: "cloud-connect" });
          expect(Exit.isSuccess(yield* Effect.exit(plainSession))).toBe(true);
          // The reset the notice asks for brings the keys back and still turns nothing on.
          yield* (yield* E2eRequireSwitch.E2eRequireSwitch).reset;
          expect(yield* store.requireState).toBe("off");
          expect(yield* verifies(token)).toBe(true);
        }),
      );
    }),
  );

  it.effect(
    "a torn key file still refuses every login where require mode was on, and reset recovers to off while revoking old sessions",
    () =>
      Effect.gen(function* () {
        const dir = yield* tempDir;
        const staleToken = yield* onServer(
          dir,
          { settings: {} },
          Effect.gen(function* () {
            const session = yield* plainSession;
            yield* switchOn;
            return session.token;
          }),
        );
        yield* tearStaticKey(dir);
        yield* onServer(
          dir,
          { settings: {} },
          Effect.gen(function* () {
            const store = yield* Devices.E2eDeviceStore;
            expect(yield* store.state).toMatchObject({ status: "locked", requireWasOn: true });
            const auth = yield* EnvironmentAuth.EnvironmentAuth;
            expect(
              Exit.isFailure(
                yield* Effect.exit(auth.createPairingLink({ subject: "cloud-connect" })),
              ),
            ).toBe(true);
            yield* (yield* E2eRequireSwitch.E2eRequireSwitch).reset;
            expect(yield* store.requireState).toBe("off");
            expect(yield* verifies(staleToken)).toBe(false);
          }),
        );
      }),
  );

  it.effect(
    "under e2eSocket: true unreadable keys refuse logins, and reset revokes stale sessions and leaves require off",
    () =>
      Effect.gen(function* () {
        const dir = yield* tempDir;
        const token = yield* onServer(
          dir,
          { settings: { e2eSocket: true } },
          Effect.map(plainSession, (session) => session.token),
        );
        yield* tearStaticKey(dir);
        yield* onServer(
          dir,
          { settings: { e2eSocket: true } },
          Effect.gen(function* () {
            const store = yield* Devices.E2eDeviceStore;
            expect(yield* store.state).toMatchObject({ status: "locked", requireWasOn: false });
            expect(yield* verifies(token)).toBe(false);
            yield* (yield* E2eRequireSwitch.E2eRequireSwitch).reset;
            expect(yield* store.requireState).toBe("off");
            expect(yield* verifies(token)).toBe(false);
          }),
        );
      }),
  );
});

// Gate 3: a client learns from the descriptor that its login can ride the encrypted socket.
// It must say so exactly when the socket is there, or clients would try a route that is not.
it.effect("the descriptor offers session mode unless the e2eSocket setting says off", () =>
  Effect.gen(function* () {
    const descriptor = {
      environmentId: "descriptor-test",
      capabilities: { repositoryIdentity: true },
    };
    const describedWith = (settings: Parameters<typeof ServerSettings.layerTest>[0]) =>
      E2eRequire.sessionCapability.pipe(
        Effect.map((describe) => describe(descriptor)),
        Effect.provide(ServerSettings.layerTest(settings)),
      );
    for (const settings of [{}, { e2eSocket: true }]) {
      expect(yield* describedWith(settings)).toEqual({
        environmentId: "descriptor-test",
        capabilities: { repositoryIdentity: true, e2eSession: true },
      });
    }
    // Off: the descriptor is the one an older server sends, so clients connect as before.
    expect(yield* describedWith({ e2eSocket: false })).toBe(descriptor);
  }),
);
