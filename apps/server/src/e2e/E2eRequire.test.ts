/**
 * Require mode and the switch (design v3 §17.2-§17.4, amendments A-E7a).
 * Each test names the attack or bug it covers. Servers run on real files in a
 * temporary directory, so "restart" builds the same stores again.
 */
import * as NodeServices from "@effect/platform-node/NodeServices";
import { AuthAdministrativeScopes } from "@t3tools/contracts";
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
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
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
  const auth = EnvironmentAuth.layer.pipe(
    Layer.provideMerge(options.older ? Layer.empty : E2eRequire.layerActive),
    Layer.provide(ServerEnvironment.layerIdentity),
    Layer.provideMerge(ServerSettings.layerTest({})),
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
  yield* (yield* E2eRequireSwitch.E2eRequireSwitch).maybeRun(device.id);
  return device;
});

it.layer(NodeServices.layer)("E2E require mode", (it) => {
  it.effect("switches only on pinned from an enrolled device; enrolling alone (ready lost) does not", () =>
    Effect.gen(function* () {
      const dir = yield* tempDir;
      yield* onServer(
        dir,
        {},
        Effect.gen(function* () {
          const toggle = yield* E2eRequireSwitch.E2eRequireSwitch;
          const device = yield* enroll("iPhone");
          // `ready` delivered but `pinned` never arrived: nothing switched.
          expect((yield* documentOf).require).toBe(false);
          yield* toggle.maybeRun("AAAAAAAAAAAAAAAAAAAAAA");
          expect((yield* documentOf).requireOnAt).toBeNull();
          yield* toggle.maybeRun(device.id);
          const doc = yield* documentOf;
          expect(doc.require).toBe(true);
          expect(doc.requireOnAt).not.toBeNull();
          expect(doc.notValidBefore).toBe(doc.requireOnAt);
          expect(doc.revokedAt).not.toBeNull();
        }),
      );
    }),
  );

  it.effect("a crash after the enrollment write is finished by the next pinned", () =>
    Effect.gen(function* () {
      const dir = yield* tempDir;
      const device = yield* onServer(dir, {}, enroll("iPhone"));
      yield* onServer(
        dir,
        {},
        Effect.gen(function* () {
          expect((yield* documentOf).require).toBe(false);
          yield* (yield* E2eRequireSwitch.E2eRequireSwitch).maybeRun(device.id);
          expect((yield* documentOf).require).toBe(true);
        }),
      );
    }),
  );

  it.effect("with require turned off, a second device's pinned does not turn it back on", () =>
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
          const second = yield* enroll("iPad");
          yield* toggle.maybeRun(second.id);
          const doc = yield* documentOf;
          expect(doc.require).toBe(false);
          expect(doc.requireOnAt).toBe(requireOnAt);
        }),
      );
    }),
  );

  it.effect("reset keeps requireOnAt and does not re-arm the automatic switch", () =>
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
          yield* toggle.reset;
          const device = yield* enroll("New iPhone");
          yield* toggle.maybeRun(device.id);
          const doc = yield* documentOf;
          expect(doc.requireOnAt).toBe(requireOnAt);
          expect(doc.require).toBe(false);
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

  it.effect("the reusable dev token, as bearer, cookie or grant after a restart, is refused and makes no row", () =>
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
          const issued = yield* auth.createPairingLink({ subject: "cloud-connect" }).pipe(Effect.exit);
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

  it.effect("an owner pairing link under require yields an allow-listed session that keeps working", () =>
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

  it.effect("the desktop app's session survives the switch; a ticket minted before it does not", () =>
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
            .pipe(Effect.provideService(OwnerSession.OwnerSession, { source: "desktop-bootstrap" }));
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
});
